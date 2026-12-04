import { useState } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OnboardingEmbeddedAction, PreviewEmbeddedActionsResult } from "@shared/onboardingActions";
import { OnboardingStepActionsSlot as ShellOnboardingSlot, hasOnboardingStepActionsSlot } from "@/app/slots";
import type * as transportModule from "@/lib/sessionTransport";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, renderUi } from "@/ui/testing";
import type { Catalogue } from "./model";
import { OnboardingStepActionsSlot, buildEmbeddedOnboardingCatalogue, normalizeEmbeddedActionErrors } from "./onboardingSlots";

const { handlers, fetchMock, session } = vi.hoisted(() => ({
  handlers: {} as Record<string, (input: unknown) => unknown>,
  fetchMock: vi.fn(),
  session: { role: "admin" as string },
}));

vi.mock("@/lib/sessionTransport", async (original) => ({
  ...(await original<typeof transportModule>()),
  sessionFetch: fetchMock,
}));
vi.mock("@/lib/session", () => ({
  useSession: () => ({
    me: { state: "full", user: { role: session.role } },
    view: { status: "full", role: session.role },
  }),
}));
vi.mock("@/lib/trpc", async (original) => {
  const call = (path: string, input: unknown) => {
    const handler = handlers[path];
    if (!handler) return Promise.reject(new Error(`unmocked ${path}`));
    try {
      return Promise.resolve(handler(input));
    } catch (e) {
      return Promise.reject(e);
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        const key = path.join(".");
        if (prop === "queryOptions") {
          return (input?: unknown) => ({ queryKey: [key, input ?? null], queryFn: () => call(key, input) });
        }
        if (prop === "mutationOptions") return () => ({ mutationFn: (input: unknown) => call(key, input) });
        if (prop === "pathFilter" || prop === "queryFilter") return () => ({ queryKey: [key] });
        if (prop === "queryKey" || prop === "pathKey") return () => [key];
        return node([...path, prop]);
      },
    });
  return { ...(await original<typeof trpcModule>()), useTRPC: () => node([]), useTRPCClient: () => node([]) };
});

const SUB_TARGET = "subscription:01JHTESTSUB000000000000001";

function makeCatalogue(globallyEnabled: boolean): Catalogue {
  return {
    globallyEnabled,
    limits: {
      globalRunsPerMinute: 60,
      defaultPerAutomationRunsPerHour: 30,
      maxPerAutomationRunsPerHour: 600,
      maxActionsPerAutomation: 10,
      maxConditionGroups: 10,
      maxConditionsPerGroup: 20,
      minScheduleMinutes: 15,
      maxScheduleMinutes: 10080,
      maxActiveSchedules: 50,
    },
    triggers: [
      {
        key: "onboarding.step_completed",
        label: "Welcome wizard step completed",
        group: "Onboarding",
        owner: "onboarding",
        description: "A customer completed a step in the welcome wizard.",
        eventName: "onboarding.step_completed",
        outcomes: ["completed"],
        resourceType: "user",
        fields: [
          { key: "wizard_version", label: "Wizard version", type: "number", from: "event" },
          { key: "step_key", label: "Step key", type: "string", from: "event" },
          { key: "recipient_name", label: "Recipient name", type: "string", from: "context", personal: true },
        ],
        recipients: [
          { key: "actor", label: "The person who did it", kind: "user" },
          { key: "administrators", label: "Administrators", kind: "role" },
          { key: "staff", label: "All staff", kind: "role" },
        ],
      },
    ],
    actions: [
      {
        key: "email.send_template",
        label: "Send e-mail template",
        description: "Queues a published e-mail template.",
        category: "Messaging",
        owner: "mailTemplates",
        configFields: [
          { key: "templateKey", label: "E-mail template", type: "template_key", required: true },
          {
            key: "recipientMode",
            label: "Recipient source",
            type: "enum",
            required: true,
            enumOptions: [
              { value: "trigger", label: "A role or person from the trigger" },
              { value: "fixed", label: "Fixed operational e-mail address" },
            ],
          },
          { key: "recipientKey", label: "Trigger or role recipient", type: "trigger_recipient", required: true },
          { key: "fixedAddress", label: "Fixed operational e-mail", type: "email", required: true },
        ],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: true,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: true,
      },
      {
        key: "notification.send_in_app",
        label: "Send in-app notification",
        description: "Creates an in-app portal notification.",
        category: "Messaging",
        owner: "engagement",
        configFields: [
          { key: "recipientKey", label: "Recipient", type: "trigger_recipient", required: true },
          { key: "title", label: "Title", type: "string", required: true, maxLength: 160 },
          { key: "body", label: "Notification text", type: "textarea", required: true, maxLength: 500 },
        ],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: false,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: true,
      },
      {
        key: "dashboard.create_alert",
        label: "Create operational dashboard alert",
        description: "Opens an operational alert.",
        category: "Operations",
        owner: "automations",
        configFields: [],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: false,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: true,
      },
      {
        key: "support.create_ticket",
        label: "Create support ticket",
        description: "Opens a portal support ticket.",
        category: "Support",
        owner: "engagement",
        configFields: [
          { key: "recipientKey", label: "Ticket requester", type: "trigger_recipient", required: true },
          {
            key: "category",
            label: "Category",
            type: "enum",
            required: true,
            enumOptions: [{ value: "account", label: "Account" }],
          },
          {
            key: "priority",
            label: "Priority",
            type: "enum",
            required: true,
            enumOptions: [{ value: "normal", label: "Normal" }],
          },
          { key: "subject", label: "Ticket subject", type: "string", required: true, maxLength: 160 },
          { key: "body", label: "Initial message", type: "textarea", required: true, maxLength: 4000 },
        ],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: true,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: true,
      },
      {
        key: "webhook.enqueue_subscription",
        label: "Enqueue workflow webhook",
        description: "Enqueues a signed webhook delivery.",
        category: "Integrations",
        owner: "integrations",
        configFields: [],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: true,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: true,
      },
      {
        key: "webhook.call",
        label: "Call an HTTPS webhook",
        description: "Posts a signed JSON payload.",
        category: "Integrations",
        owner: "integrations",
        configFields: [
          { key: "url", label: "URL", type: "https_url", required: true },
          { key: "signingSecret", label: "Secret", type: "secret", secret: true, required: true },
        ],
        requiresOrderContext: false,
        forbidOnStaffOnlyTrigger: true,
        supportedTriggerModes: ["event", "manual", "schedule"],
        retrySafe: false,
      },
      {
        key: "order.set_completion",
        label: "Update order completion percentage",
        description: "Updates order completion.",
        category: "Order progress",
        owner: "automations",
        configFields: [],
        requiresOrderContext: true,
        forbidOnStaffOnlyTrigger: true,
        supportedTriggerModes: ["event", "manual"],
        retrySafe: true,
      },
    ] as unknown as Catalogue["actions"],
    operatorsByFieldType: {
      string: ["eq"],
      number: ["eq"],
      boolean: ["is_true"],
      enum: ["eq"],
      money_minor: ["eq"],
      datetime: ["exists"],
      public_id: ["exists"],
    },
    starterRecipes: [],
    pickerOptions: {
      statuses: [],
      stages: [],
      workflows: [],
      paymentMethods: [],
      paymentProviders: [],
      intakeQuestionnaires: [],
      intakeDecisions: [],
      emailTemplates: [
        {
          templateKey: "custom.welcome_customer",
          name: "Welcome Customer",
          category: "account",
          kind: "custom",
          declaredVars: ["recipient_name", "wizard_version"],
        },
      ],
      webhookSubscriptions: [
        {
          targetKey: SUB_TARGET,
          label: "Onboarding CRM Hook",
          enabled: true,
          signingEnabled: true,
        },
      ],
      webhookTargets: [
        {
          targetKey: SUB_TARGET,
          kind: "subscription",
          label: "Onboarding CRM Hook",
          configured: true,
          enabled: true,
          signingEnabled: true,
        },
        {
          targetKey: "production:P101",
          kind: "production",
          label: "Production P101",
          configured: true,
          enabled: true,
          signingEnabled: true,
        },
      ],
      fieldOptionSources: {},
    },
  } as unknown as Catalogue;
}

function ControlledSlotHost({
  initial = [],
  errors,
}: {
  initial?: OnboardingEmbeddedAction[];
  errors?: Readonly<Record<string, string>>;
}) {
  const [actions, setActions] = useState<OnboardingEmbeddedAction[]>(initial);
  return (
    <main>
      <h1>Welcome wizard</h1>
      <section aria-labelledby="actions-heading">
        <h2 id="actions-heading">Background actions</h2>
        <OnboardingStepActionsSlot value={actions} onChange={setActions} errors={errors} />
      </section>
    </main>
  );
}

describe("OnboardingStepActionsSlot (Increment 12 D4)", () => {
  beforeEach(() => {
    for (const k of Object.keys(handlers)) delete handlers[k];
    handlers["automations.catalogue"] = () => makeCatalogue(false);
    handlers["automations.embedded.preview"] = (): PreviewEmbeddedActionsResult => ({
      valid: true,
      dryRun: true,
      engineEnabled: false,
      issues: [],
      plannedSteps: [
        {
          stepIndex: 0,
          stepKey: "act_1",
          actionKey: "notification.send_in_app",
          wouldRun: false,
          previewSummary: "Send in-app notification to actor",
        },
      ],
    });
  });

  it("registers OnboardingStepActionsSlot in app/slots.tsx and filters disallowed actions, production webhooks, and personal ticket placeholders", () => {
    expect(hasOnboardingStepActionsSlot()).toBe(true);

    const filtered = buildEmbeddedOnboardingCatalogue(makeCatalogue(true));
    expect(filtered.actions.map((a) => a.key)).toEqual([
      "email.send_template",
      "notification.send_in_app",
      "dashboard.create_alert",
      "support.create_ticket",
      "webhook.enqueue_subscription",
    ]);
    expect(filtered.limits.maxActionsPerAutomation).toBe(5);
    expect(filtered.pickerOptions?.webhookTargets.map((t) => t.targetKey)).toEqual([SUB_TARGET]);

    const trigger = filtered.triggers.find((t) => t.key === "onboarding.step_completed");
    expect(trigger?.recipients.find((r) => r.key === "actor")?.label).toBe("The customer");

    const mapped = normalizeEmbeddedActionErrors(
      [{ stepKey: "act_1", actionKey: "webhook.enqueue_subscription", config: { targetKey: "" } }],
      { _root: "Needs attention", "0.config.targetKey": "Choose a saved subscription." },
    );
    expect(mapped).toEqual({
      actions: "Needs attention",
      "act_1.targetKey": "Choose a saved subscription.",
    });
  });

  it("shows the engine-off warning linking to /admin/automations, labels actor 'The customer', hides production:P101, reorders/removes 1-5 actions, previews without side effects, and passes WCAG 2.2 AA axe", async () => {
    const user = userEvent.setup();
    const { container } = renderUi(<ControlledSlotHost />);

    // Engine-off banner + link to /admin/automations
    expect(await screen.findByText("Automations are turned off")).toBeInTheDocument();
    const centreLink = screen.getByRole("link", { name: "Open Automation Centre" });
    expect(centreLink).toHaveAttribute("href", "/admin/automations");

    // Add action 1: notification.send_in_app
    const addSelect = screen.getByLabelText("Add an action") as HTMLSelectElement;
    const optionValues = Array.from(addSelect.options).map((o) => o.value).filter(Boolean);
    expect(optionValues).toEqual([
      "email.send_template",
      "notification.send_in_app",
      "dashboard.create_alert",
      "support.create_ticket",
      "webhook.enqueue_subscription",
    ]);

    await user.selectOptions(addSelect, "notification.send_in_app");
    expect(await screen.findByText("Action 1: Send in-app notification")).toBeInTheDocument();

    // Recipient select shows "The customer" for value "actor"
    const recipientSelect = screen.getByLabelText(/Recipient/) as HTMLSelectElement;
    expect(recipientSelect.value).toBe("actor");
    expect(within(recipientSelect).getByRole("option", { name: "The customer" })).toBeInTheDocument();

    // Add action 2: webhook.enqueue_subscription -> shows subscription:<ULID> only, never production:P101
    await user.selectOptions(screen.getByLabelText("Add an action"), "webhook.enqueue_subscription");
    expect(await screen.findByText("Action 2: Enqueue workflow webhook")).toBeInTheDocument();
    const webhookSelect = screen.getByLabelText(/Webhook subscription/) as HTMLSelectElement;
    const whValues = Array.from(webhookSelect.options).map((o) => o.value).filter(Boolean);
    expect(whValues).toEqual([SUB_TARGET]);
    expect(whValues).not.toContain("production:P101");

    // Reorder action 2 up -> becomes Action 1
    await user.click(screen.getByRole("button", { name: "Move action 2 up" }));
    expect(screen.getByText("Action 1: Enqueue workflow webhook")).toBeInTheDocument();
    expect(screen.getByText("Action 2: Send in-app notification")).toBeInTheDocument();

    // Remove action 1 -> notification remains as Action 1
    await user.click(screen.getByRole("button", { name: "Remove action 1" }));
    expect(screen.queryByText("Action 1: Enqueue workflow webhook")).not.toBeInTheDocument();
    expect(screen.getByText("Action 1: Send in-app notification")).toBeInTheDocument();

    // Preview actions -> dry-run summary shown
    await user.click(screen.getByRole("button", { name: "Preview actions" }));
    expect(await screen.findByText("Dry-run preview (nothing is sent)")).toBeInTheDocument();
    expect(
      screen.getByText(/Skipped while automations are off: Send in-app notification to actor/),
    ).toBeInTheDocument();

    await expectNoAxeViolations(container);

    // Verify lazy ShellOnboardingSlot renders through app/slots.tsx
    const shellView = renderUi(
      <main>
        <h1>Shell host</h1>
        <ShellOnboardingSlot value={[]} onChange={() => {}} />
      </main>,
    );
    await waitFor(() => {
      expect(within(shellView.container).getByText("Automations are turned off")).toBeInTheDocument();
    });
  });
});
