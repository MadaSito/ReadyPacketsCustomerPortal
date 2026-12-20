import type { ReactElement } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type * as trpcModule from "@/lib/trpc";
import { expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { complianceAdminNav, complianceAdminRoutes } from "./index";
import IntakeAdminPage from "./IntakeAdminPage";
import IntakeSubmissionsPage from "./IntakeSubmissionsPage";
import InvoiceDetailPage from "./InvoiceDetailPage";
import InvoicesAdminPage from "./InvoicesAdminPage";
import PoliciesAdminPage from "./PoliciesAdminPage";
import PolicyDetailPage from "./PolicyDetailPage";
import { AdminReceiptDetailPage } from "../receipts/ReceiptViews";
import { OrderInvoicesTab } from "../customer/InvoicePages";
import { acceptanceCounts, blankField, draftsToFields, type FieldDraft, type PolicyAcceptance } from "./model";

/** Generic fake of the tRPC/TanStack proxy: every procedure path resolves through `handlers`. */
const { handlers, calls, session } = vi.hoisted(() => ({
  handlers: new Map<string, (input: unknown) => unknown>(),
  calls: [] as { path: string; input: unknown }[],
  session: { role: "admin" as string },
}));

function proxy(path: string[]): unknown {
  const key = path.join(".");
  const run = async (input: unknown) => {
    calls.push({ path: key, input });
    const handler = handlers.get(key);
    if (!handler) throw new Error(`no handler for ${key}`);
    return handler(input);
  };
  const api = {
    queryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({ queryKey: [key, input], queryFn: () => run(input), ...opts }),
    infiniteQueryOptions: (input: unknown, opts: Record<string, unknown> = {}) => ({
      queryKey: [key, input, "infinite"],
      queryFn: ({ pageParam }: { pageParam: unknown }) => run({ ...(input as object), cursor: pageParam ?? undefined }),
      initialPageParam: null,
      ...opts,
    }),
    mutationOptions: (opts: Record<string, unknown> = {}) => ({ mutationFn: run, ...opts }),
    queryKey: (input?: unknown) => [key, input],
    pathKey: () => [key],
  };
  return new Proxy(api, { get: (target, prop: string) => (prop in target ? target[prop as keyof typeof target] : proxy([...path, prop])) });
}

vi.mock("@/lib/trpc", async (original) => ({ ...(await original<typeof trpcModule>()), useTRPC: () => proxy([]) }));
vi.mock("@/lib/session", () => ({ useSession: () => ({ me: { state: "full", user: { role: session.role } }, view: { status: "full", role: session.role } }) }));

const now = new Date("2026-11-20T09:00:00.000Z");
const DOC = "01JTEST0000000000000000001";
const V1 = "01JTEST0000000000000000002";
const V2 = "01JTEST0000000000000000003";
const USER = "01JTEST0000000000000000004";
const ORDER = "01JTEST0000000000000000005";
const QN = "01JTEST0000000000000000006";
const INV = "01JTEST0000000000000000007";
const PAY = "01JTESTPAYMENT00000000000A";
const HASH = "a".repeat(64);

const callsTo = (path: string) => calls.filter((c) => c.path === path);
const pageByPath = (path: string, element: ReactElement, pattern: string) => renderUi(<Route path={pattern}>{element}</Route>, { path });

beforeEach(() => {
  handlers.clear();
  calls.length = 0;
  session.role = "admin";
  handlers.set("orders.admin.agreementGate.get", () => ({
    enabled: false,
    policyPublicId: null,
    applyTo: { placeOrder: true, workOnOrder: true },
    signatureMode: "typed_name",
    askAgainOnNewVersion: true,
    policy: null,
    choices: [],
  }));
  handlers.set("compliance.policies.admin.signatureNameCheck.get", () => ({ mode: "require" }));
  handlers.set("compliance.policies.enforcement.defaultStatus", () => ({
    disabledByHost: false,
    warningText: "Review {policy} before {deadline} ({timeLeft} left).",
  }));
  handlers.set("compliance.policies.enforcement.status", () => ({
    disabledByHost: false,
    canEnable: true,
    mode: "none",
    graceHours: 72,
    warningText: null,
    expectedVersion: 1,
    affectedCount: 0,
  }));
  handlers.set("compliance.policies.notices.status", () => ({
    delayHours: 24,
    notice: null,
  }));
  handlers.set("compliance.receipts.admin.forOrder", () => []);
});

describe("registry exports", () => {
  it("exports lazy console routes and nav items with capabilities", () => {
    expect(complianceAdminRoutes.map((r) => r.path)).toEqual(["/admin/policies", "/admin/policies/:documentId", "/admin/intake", "/admin/intake/submissions", "/admin/invoices", "/admin/invoices/:invoiceId"]);
    for (const route of complianceAdminRoutes) expect(route.capability).toBeTruthy();
    expect(complianceAdminRoutes.every((r) => r.path.startsWith("/admin/") && (r.access === "admin" || r.access === "staff"))).toBe(true);
    expect(complianceAdminNav.every((n) => n.area === "console" && complianceAdminRoutes.some((r) => r.path === n.href))).toBe(true);
  });
});

describe("policies", () => {
  const summary = {
    documentPublicId: DOC,
    slug: "terms-of-service",
    title: "Terms of service",
    audience: "customer",
    kind: "standard" as const,
    requiresAcceptance: true,
    requiresTypedSignature: false,
    active: true,
    version: 2,
    currentPublishedVersion: { versionPublicId: V1, versionNumber: 1, versionLabel: "1.0", contentHash: HASH, effectiveAt: now, publishedAt: now },
    draftCount: 1,
    publishedCount: 1,
    updatedAt: now,
  };
  const version = (id: string, n: number, status: "draft" | "published") => ({
    versionPublicId: id,
    versionNumber: n,
    versionLabel: `${n}.0`,
    status,
    contentFormat: "safe_markdown",
    bodyText: `# Heading ${n}\n\nSynthetic policy text.`,
    contentHash: HASH,
    changeSummary: null,
    effectiveAt: now,
    publishedAt: status === "published" ? now : null,
    origin: "portal",
    createdAt: now,
  });
  const acceptance = (id: string, versionPublicId: string, n: number, typed = false) => ({
    acceptancePublicId: id,
    documentPublicId: DOC,
    slug: "terms-of-service",
    title: "Terms of service",
    versionPublicId,
    versionNumber: n,
    versionLabel: `${n}.0`,
    versionContentHash: HASH,
    acceptedAt: now,
    requestId: "req-1",
    method: typed ? "typed_signature" : "portal_checkbox",
    hasTypedSignature: typed,
    orderPublicId: null,
    origin: "portal",
    userPublicId: USER,
    sourceAddressPseudonym: null,
  });

  it("shows a guiding empty state with no axe violations", async () => {
    handlers.set("compliance.policies.admin.listDocuments", () => []);
    const { container } = renderUi(<PoliciesAdminPage />, { path: "/admin/policies" });
    expect(await screen.findByText("No policies yet")).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await expectNoAxeViolations(container);
  });

  it("lists documents and creates a draft policy, then opens it", async () => {
    handlers.set("compliance.policies.admin.listDocuments", () => [summary]);
    handlers.set("compliance.policies.admin.createDocument", () => ({ documentPublicId: DOC, draftVersionPublicId: V2, contentHash: HASH }));
    const user = userEvent.setup();
    const { container, location } = renderUi(<PoliciesAdminPage />, { path: "/admin/policies" });
    expect((await screen.findAllByRole("link", { name: "Terms of service" }))[0]).toHaveAttribute("href", `/admin/policies/${DOC}`);
    await expectNoAxeViolations(container);
    await user.click(screen.getByRole("button", { name: "New policy" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    expect(await within(dialog).findByText(/address name must be/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/^Title/), "Privacy notice");
    await user.type(within(dialog).getByLabelText(/^Address name/), "privacy-notice");
    await user.type(within(dialog).getByLabelText(/^Policy text/), "We keep only what we need.");
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/policies/${DOC}`));
    expect(callsTo("compliance.policies.admin.createDocument")[0]?.input).toMatchObject({ slug: "privacy-notice", title: "Privacy notice", audience: "customer", requiresAcceptance: true, versionLabel: "1.0" });
  });

  it("shows versions, acceptance statistics and evidence, and publishes a draft only after typed confirmation", async () => {
    handlers.set("compliance.policies.admin.getDocument", () => ({ document: { ...summary }, versions: [version(V2, 2, "draft"), version(V1, 1, "published")] }));
    handlers.set("compliance.policies.admin.listAcceptances", () => ({ items: [acceptance("01JTESTACCEPT0000000000001", V1, 1), acceptance("01JTESTACCEPT0000000000002", V1, 1, true)], nextCursor: null }));
    handlers.set("compliance.policies.admin.publishVersion", () => ({ versionPublicId: V2 }));
    const user = userEvent.setup();
    const { container } = pageByPath(`/admin/policies/${DOC}`, <PolicyDetailPage />, "/admin/policies/:documentId");
    expect(await screen.findByRole("heading", { level: 1, name: "Terms of service" })).toBeInTheDocument();
    expect(await screen.findByText("v1 · 1.0: 2 accepted, 1 signed")).toBeInTheDocument();
    expect(screen.getByText("Counts include every matching record.")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: USER })[0]).toHaveAttribute("href", `/admin/customers/${USER}`);
    await expectNoAxeViolations(container);

    await user.click(screen.getAllByRole("button", { name: "Publish version 2" })[0]!);
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: "Publish version" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type 2.0 to confirm/), "2.0");
    expect(confirm).toBeEnabled();
    await expectNoAxeViolations(dialog);
    await user.click(confirm);
    await waitFor(() => expect(callsTo("compliance.policies.admin.publishVersion")).toHaveLength(1));
    expect((callsTo("compliance.policies.admin.publishVersion")[0]?.input as { versionPublicId: string; effectiveAt: Date }).versionPublicId).toBe(V2);
    expect((callsTo("compliance.policies.admin.publishVersion")[0]?.input as { effectiveAt: Date }).effectiveAt).toBeInstanceOf(Date);
  });

  it("filters evidence by version and customer and marks partial counts", async () => {
    handlers.set("compliance.policies.admin.getDocument", () => ({ document: { ...summary }, versions: [version(V1, 1, "published")] }));
    handlers.set("compliance.policies.admin.listAcceptances", () => ({ items: [acceptance("01JTESTACCEPT0000000000001", V1, 1)], nextCursor: "next" }));
    const user = userEvent.setup();
    pageByPath(`/admin/policies/${DOC}`, <PolicyDetailPage />, "/admin/policies/:documentId");
    expect(await screen.findByText("v1 · 1.0: 1+ accepted")).toBeInTheDocument();
    const customer = screen.getAllByLabelText("Customer ID")[0]!;
    await user.type(customer, "not-an-id{Enter}");
    expect(await screen.findByText(/customer ID is 26 characters/)).toBeInTheDocument();
    await user.clear(customer);
    await user.type(customer, `${USER}{Enter}`);
    await waitFor(() => expect(callsTo("compliance.policies.admin.listAcceptances").some((c) => (c.input as { userPublicId?: string }).userPublicId === USER)).toBe(true));
  });

  it("counts acceptances per version", () => {
    const items = [
      { versionPublicId: "a", versionLabel: "1.0", versionNumber: 1, hasTypedSignature: false },
      { versionPublicId: "b", versionLabel: "2.0", versionNumber: 2, hasTypedSignature: true },
      { versionPublicId: "a", versionLabel: "1.0", versionNumber: 1, hasTypedSignature: true },
    ] as PolicyAcceptance[];
    expect(acceptanceCounts(items)).toEqual([
      { versionPublicId: "b", versionLabel: "2.0", versionNumber: 2, count: 1, typed: 1 },
      { versionPublicId: "a", versionLabel: "1.0", versionNumber: 1, count: 2, typed: 1 },
    ]);
  });

  it("configures D14 Order agreement (MNDA), D11 signature check, and D12 Markdown import without auto-publishing", async () => {
    handlers.set("compliance.policies.admin.listDocuments", () => [summary]);
    handlers.set("orders.admin.agreementGate.get", () => ({
      enabled: false,
      policyPublicId: null,
      applyTo: { placeOrder: true, workOnOrder: true },
      signatureMode: "typed_name",
      askAgainOnNewVersion: true,
      policy: null,
      choices: [{ publicId: DOC, title: "Mutual NDA", versionLabel: "1.0" }],
    }));
    handlers.set("orders.admin.agreementGate.update", (input) => ({
      ...(input as { setting: Record<string, unknown> }).setting,
      policy: { publicId: DOC, title: "Mutual NDA", versionLabel: "1.0" },
      choices: [{ publicId: DOC, title: "Mutual NDA", versionLabel: "1.0" }],
    }));
    handlers.set("compliance.policies.admin.signatureNameCheck.update", (input) => input);

    const user = userEvent.setup();
    const { container } = renderUi(<PoliciesAdminPage />, { path: "/admin/policies" });
    const agreementSection = await screen.findByRole("region", { name: "Order agreement (MNDA)" });
    const enableCheckbox = await within(agreementSection).findByRole("checkbox", { name: /Require order agreement/ });
    expect(enableCheckbox).toBeDisabled();

    await user.selectOptions(within(agreementSection).getByLabelText(/^Agreement policy/), DOC);
    expect(enableCheckbox).toBeEnabled();
    await user.click(enableCheckbox);
    await user.click(within(agreementSection).getByRole("button", { name: "Save order agreement" }));
    await waitFor(() =>
      expect(callsTo("orders.admin.agreementGate.update")[0]?.input).toMatchObject({
        expectedEnabled: false,
        setting: {
          enabled: true,
          policyPublicId: DOC,
          signatureMode: "typed_name",
          askAgainOnNewVersion: true,
          applyTo: { placeOrder: true, workOnOrder: true },
        },
      }),
    );

    await user.selectOptions(screen.getByLabelText("Signature verification mode"), "warn");
    await user.click(screen.getByRole("button", { name: "Save signature check" }));
    await waitFor(() =>
      expect(callsTo("compliance.policies.admin.signatureNameCheck.update")[0]?.input).toEqual({ mode: "warn" }),
    );
    await expectNoAxeViolations(container);

    // D12: importing a Markdown file fills the draft editor without auto-publishing
    await user.click(screen.getByRole("button", { name: "New policy" }));
    const dialog = await screen.findByRole("dialog");
    const fileInput = dialog.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toBeTruthy();
    const mdFile = new File(["# Imported NDA\n\nConfidentiality obligations apply."], "mnda.md", {
      type: "text/markdown",
    });
    await user.upload(fileInput, mdFile);
    await waitFor(() =>
      expect((within(dialog).getByLabelText(/^Policy text/) as HTMLTextAreaElement).value).toContain("# Imported NDA"),
    );
    expect(callsTo("compliance.policies.admin.publishVersion")).toHaveLength(0);
  });

  it("Increment 10 (D2.6): renders Used by workflow phases table and warns before retiring or restricting a policy used by a published workflow phase", async () => {
    const WF_PUB = "01JICEQUEENWF0000000000001";
    const WF_DRAFT = "01JICEQUEENWFDRAFT00000002";
    let currentUsedBy = [
      {
        workflowPublicId: WF_PUB,
        workflowKey: "ice_queen_standard",
        workflowName: "Ice Queen Standard",
        stageKey: "phase_1_intake",
        stageName: "Document review",
        status: "published" as const,
        versionNumber: 2,
        draftPublicId: null,
        policyMode: "required" as const,
      },
      {
        workflowPublicId: WF_DRAFT,
        workflowKey: "ice_queen_rush",
        workflowName: "Ice Queen Rush",
        stageKey: "phase_2_handoff",
        stageName: "Final handoff",
        status: "draft" as const,
        versionNumber: null,
        draftPublicId: WF_DRAFT,
        policyMode: "optional" as const,
      },
    ];
    handlers.set("compliance.policies.admin.getDocument", () => ({
      document: { ...summary },
      versions: [version(V1, 1, "published")],
      usedByWorkflowPhases: currentUsedBy,
    }));
    handlers.set("compliance.policies.admin.listAcceptances", () => ({ items: [], nextCursor: null }));
    handlers.set("compliance.policies.admin.updateDocument", () => ({ updated: true }));

    const user = userEvent.setup();
    const { container, unmount } = pageByPath(`/admin/policies/${DOC}`, <PolicyDetailPage />, "/admin/policies/:documentId");

    const usageRegion = await screen.findByRole("region", { name: "Used by workflow phases" });
    expect(within(usageRegion).getAllByRole("link", { name: "Ice Queen Standard" })[0]).toHaveAttribute(
      "href",
      `/admin/workflows/${WF_PUB}/versions`,
    );
    expect(within(usageRegion).getAllByRole("link", { name: "Ice Queen Rush" })[0]).toHaveAttribute(
      "href",
      `/admin/workflows/drafts/${WF_DRAFT}`,
    );
    expect(within(usageRegion).getAllByText("Document review").length).toBeGreaterThan(0);
    expect(within(usageRegion).getAllByText("Published v2").length).toBeGreaterThan(0);
    expect(within(usageRegion).getAllByText("Draft").length).toBeGreaterThan(0);
    await expectNoAxeViolations(container);

    // Clicking "Retire policy" opens ConfirmDialog with warning naming only the published workflow phase
    await user.click(screen.getByRole("button", { name: "Retire policy" }));
    const retireDialog = await screen.findByRole("alertdialog", { name: "Retire Terms of service?" });
    expect(within(retireDialog).getByText("Used by published workflow phases")).toBeInTheDocument();
    expect(within(retireDialog).getByText(/1 published workflow phase uses this policy\./)).toBeInTheDocument();
    expect(within(retireDialog).getByText(/Customers cannot submit required phases while this policy is unavailable\./)).toBeInTheDocument();
    expect(within(retireDialog).getByText("Ice Queen Standard")).toBeInTheDocument();
    expect(within(retireDialog).queryByText("Ice Queen Rush")).not.toBeInTheDocument();
    await expectNoAxeViolations(retireDialog);

    await user.click(within(retireDialog).getByRole("button", { name: "Retire policy" }));
    await waitFor(() =>
      expect(callsTo("compliance.policies.admin.updateDocument").at(-1)?.input).toMatchObject({
        documentPublicId: DOC,
        active: false,
      }),
    );

    // Edit settings dialog shows the same warning when Audience is switched to Staff and admins
    await user.click(screen.getByRole("button", { name: "Edit settings" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "Policy settings" });
    expect(within(settingsDialog).queryByText("Used by published workflow phases")).not.toBeInTheDocument();
    await user.selectOptions(within(settingsDialog).getByLabelText("Audience"), "staff");
    expect(await within(settingsDialog).findByText("Used by published workflow phases")).toBeInTheDocument();
    await expectNoAxeViolations(settingsDialog);
    unmount();

    // Empty state when no workflow phases reference the policy (tested in dark theme too)
    currentUsedBy = [];
    document.documentElement.dataset.theme = "dark";
    try {
      const emptyRender = pageByPath(`/admin/policies/${DOC}`, <PolicyDetailPage />, "/admin/policies/:documentId");
      const emptyRegion = await screen.findByRole("region", { name: "Used by workflow phases" });
      expect(within(emptyRegion).getByText("No workflow phases use this policy.")).toBeInTheDocument();
      await expectNoAxeViolations(emptyRender.container);
      emptyRender.unmount();
    } finally {
      delete document.documentElement.dataset.theme;
    }
  });

  it("renders Custom acceptance badge, Used by the welcome wizard callout, and retire refusal warning with no axe violations", async () => {
    const customDoc = {
      ...summary,
      slug: "welcome-custom-ack",
      title: "Ice Queen project charter",
      kind: "custom_acceptance" as const,
      requiresAcceptance: false,
      requiresTypedSignature: true,
    };
    handlers.set("compliance.policies.admin.listDocuments", () => [customDoc]);
    const listView = renderUi(<PoliciesAdminPage />, { path: "/admin/policies" });
    expect((await screen.findAllByText("Ice Queen project charter")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Custom acceptance").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Welcome wizard, typed signature").length).toBeGreaterThan(0);
    await expectNoAxeViolations(listView.container);
    listView.unmount();

    handlers.set("compliance.policies.admin.getDocument", () => ({
      document: customDoc,
      versions: [version(V1, 1, "published")],
      usedByWorkflowPhases: [],
      usedByWelcomeWizard: {
        usedByEnabledPublished: true,
        usedByDisabledPublished: false,
        usedByDraft: true,
        publishedVersionNumber: 2,
        stepLabels: ["Accept project charter"],
      },
    }));
    handlers.set("compliance.policies.admin.listAcceptances", () => ({ items: [], nextCursor: null }));
    handlers.set("compliance.policies.admin.updateDocument", (raw) => {
      const input = raw as { active: boolean };
      if (!input.active) {
        throw {
          safe: {
            code: "CONFLICT",
            reasonCode: "POLICY_IN_USE_BY_WELCOME_WIZARD",
            safeMessage:
              "This policy is used by the enabled welcome wizard. Remove it from the published welcome wizard or disable the welcome wizard before retiring it or restricting it to staff.",
            requestId: "req_wiz_guard_1",
          },
        };
      }
      return { updated: true };
    });

    const user = userEvent.setup();
    const detailView = pageByPath(`/admin/policies/${DOC}`, <PolicyDetailPage />, "/admin/policies/:documentId");
    const wizardRegion = await screen.findByRole("region", { name: "Used by the welcome wizard" });
    expect(within(wizardRegion).getByRole("link", { name: "Welcome wizard" })).toHaveAttribute("href", "/admin/onboarding");
    expect(within(wizardRegion).getByText(/enabled published version \(v2\), current draft/)).toBeInTheDocument();
    expect(within(wizardRegion).getByText("Accept project charter")).toBeInTheDocument();
    expect(screen.getByText("Custom acceptance")).toBeInTheDocument();
    expect(screen.getByText("Welcome wizard only, with typed signature")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Used by workflow phases" })).not.toBeInTheDocument();
    await expectNoAxeViolations(detailView.container);

    // Retire policy dialog warns and surfaces server refusal
    await user.click(screen.getByRole("button", { name: "Retire policy" }));
    const retireDialog = await screen.findByRole("alertdialog", { name: "Retire Ice Queen project charter?" });
    expect(
      within(retireDialog).getByText(
        "This policy is used by the enabled welcome wizard. Remove it from the published welcome wizard or disable the welcome wizard before retiring it or restricting it to staff.",
      ),
    ).toBeInTheDocument();
    await expectNoAxeViolations(retireDialog);
    await user.click(within(retireDialog).getByRole("button", { name: "Retire policy" }));
    expect(await within(retireDialog).findAllByText(/used by the enabled welcome wizard/)).not.toHaveLength(0);
    await user.keyboard("{Escape}");

    // Edit settings on custom acceptance keeps audience = customer & requiresAcceptance = false while preserving typed signature toggle
    await user.click(screen.getByRole("button", { name: "Edit settings" }));
    const settingsDialog = await screen.findByRole("dialog", { name: "Policy settings" });
    expect(within(settingsDialog).queryByLabelText("Audience")).not.toBeInTheDocument();
    expect(within(settingsDialog).getByText("Custom acceptance policies apply only in the welcome wizard for customers.")).toBeInTheDocument();
    await expectNoAxeViolations(settingsDialog);
    await user.click(within(settingsDialog).getByRole("button", { name: "Save settings" }));
    await waitFor(() =>
      expect(callsTo("compliance.policies.admin.updateDocument").at(-1)?.input).toMatchObject({
        documentPublicId: DOC,
        audience: "customer",
        requiresAcceptance: false,
        requiresTypedSignature: true,
        active: true,
      }),
    );
    detailView.unmount();
  });
});

describe("intake builder", () => {
  const field = (patch: Partial<FieldDraft>): FieldDraft => ({ ...blankField(), key: "company_name", label: "Company name", ...patch });

  it("validates and converts builder drafts", () => {
    expect(draftsToFields([])).toEqual({ error: expect.stringContaining("between 1 and 40") });
    expect(draftsToFields([field({ key: "Bad Key" })])).toEqual({ error: expect.stringContaining("key must be") });
    expect(draftsToFields([field({}), field({})])).toEqual({ error: expect.stringContaining("already used") });
    expect(draftsToFields([field({ type: "single_choice", options: "" })])).toEqual({ error: expect.stringContaining("options") });
    expect(draftsToFields([field({ type: "short_text", maxLength: "900" })])).toEqual({ error: expect.stringContaining("1 to 500") });
    expect(draftsToFields([field({ type: "multi_choice", options: "a | Alpha\nb", minSelections: "1", maxSelections: "2", section: "About", required: false })])).toEqual({
      fields: [{ key: "company_name", label: "Company name", type: "multi_choice", required: false, sensitive: true, section: "About", options: [{ value: "a", label: "Alpha" }, { value: "b", label: "b" }], minSelections: 1, maxSelections: 2 }],
    });
  });

  it("lists questionnaires, creates one with the field builder and publishes a draft after typed confirmation", async () => {
    handlers.set("compliance.intake.admin.listQuestionnaires", () => [
      { questionnairePublicId: QN, slug: "project-intake", title: "Project intake", description: null, scopeKind: "default", scopeRef: null, active: true, version: 1, currentPublishedVersion: null, draftVersionPublicId: "01JTEST0000000000000000008", updatedAt: now },
    ]);
    handlers.set("compliance.intake.admin.createQuestionnaire", () => ({ questionnairePublicId: QN }));
    handlers.set("compliance.intake.admin.publishVersion", () => ({}));
    const user = userEvent.setup();
    const { container } = renderUi(<IntakeAdminPage />, { path: "/admin/intake" });
    expect((await screen.findAllByText("Project intake"))[0]).toBeInTheDocument();
    expect(screen.getAllByText("All orders")[0]).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "New questionnaire" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Title/), "Onboarding");
    await user.type(within(dialog).getByLabelText(/^Identifier/), "onboarding");
    await user.type(within(dialog).getByLabelText(/^Question/), "Company name");
    await user.type(within(dialog).getByLabelText(/^Key/), "company_name");
    await user.click(within(dialog).getByRole("button", { name: "Add question" }));
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    expect(await within(dialog).findByText(/Question 2: the key must be/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Remove question 2" }));
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Create draft" }));
    await waitFor(() => expect(callsTo("compliance.intake.admin.createQuestionnaire")).toHaveLength(1));
    expect(callsTo("compliance.intake.admin.createQuestionnaire")[0]?.input).toMatchObject({ slug: "onboarding", title: "Onboarding", scopeKind: "default", fields: [{ key: "company_name", label: "Company name", type: "short_text" }] });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getAllByRole("button", { name: "Publish Project intake" })[0]!);
    const confirm = await screen.findByRole("alertdialog");
    await user.type(within(confirm).getByLabelText(/to confirm/), "project-intake");
    await user.click(within(confirm).getByRole("button", { name: "Publish" }));
    await waitFor(() => expect(callsTo("compliance.intake.admin.publishVersion")[0]?.input).toEqual({ versionPublicId: "01JTEST0000000000000000008" }));
  });
});

describe("intake submissions", () => {
  const item = {
    questionnairePublicId: QN,
    slug: "project-intake",
    title: "Project intake",
    description: null,
    scopeKind: "default",
    scopeRef: null,
    boundVersion: {
      versionPublicId: "01JTEST0000000000000000008",
      versionNumber: 1,
      schemaHash: HASH,
      fields: [
        { key: "company_name", label: "Company name", type: "short_text", required: true, sensitive: false },
        { key: "size", label: "Team size", type: "single_choice", required: true, sensitive: true, options: [{ value: "s", label: "Small" }] },
      ],
    },
    submission: { submissionPublicId: "01JTEST0000000000000000009", status: "submitted", revisionNumber: 2, answers: { company_name: "Synthetic Co", size: "s" }, latestReviewNote: null, submittedAt: now, reviewedAt: null, origin: "portal", updatedAt: now },
    canWrite: false,
    canReview: true,
  };

  it("loads an order from the link, shows answers and revisions, and requires a note to return for changes", async () => {
    session.role = "staff";
    handlers.set("compliance.intake.listForOrder", () => ({ orderPublicId: ORDER, orderReference: "RP-2026-000001", lockState: "none", items: [item] }));
    handlers.set("compliance.intake.getSubmission", () => ({
      item,
      revisions: [{ revisionPublicId: "01JTEST0000000000000000010", revisionNumber: 2, eventKind: "submitted", actorRole: "customer", answers: item.submission.answers, reviewNote: null, occurredAt: now }],
      nextCursor: null,
    }));
    handlers.set("compliance.intake.review", () => ({}));
    const user = userEvent.setup();
    const { container } = renderUi(<IntakeSubmissionsPage />, { path: `/admin/intake/submissions?order=${ORDER}` });
    expect((await screen.findAllByText("Synthetic Co"))[0]).toBeInTheDocument();
    expect(screen.getAllByText("Small")[0]).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: "RP-2026-000001" })[0]).toHaveAttribute("href", `/admin/orders/${ORDER}`);
    await user.click(screen.getByRole("button", { name: /Show revision history/ }));
    expect((await screen.findAllByText("#2"))[0]).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Review Project intake" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: "Return for changes" }));
    await user.click(within(dialog).getByRole("button", { name: "Save review" }));
    expect(await within(dialog).findByText("Tell the customer what needs to change.")).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/Note to the customer/), "Please add the team size.");
    await user.click(within(dialog).getByRole("button", { name: "Save review" }));
    await waitFor(() => expect(callsTo("compliance.intake.review")[0]?.input).toEqual({ submissionPublicId: "01JTEST0000000000000000009", decision: "returned_for_changes", reviewNote: "Please add the team size." }));
  });

  it("validates the order ID before loading", async () => {
    const user = userEvent.setup();
    renderUi(<IntakeSubmissionsPage />, { path: "/admin/intake/submissions" });
    await user.type(screen.getByLabelText(/Order ID/), "abc");
    await user.click(screen.getByRole("button", { name: "Show submissions" }));
    expect(await screen.findByText(/26-character order ID/)).toBeInTheDocument();
    expect(callsTo("compliance.intake.listForOrder")).toHaveLength(0);
  });
});

describe("invoices", () => {
  const summary = {
    invoicePublicId: INV,
    orderPublicId: ORDER,
    orderReference: "RP-2026-000001",
    invoiceNumber: "INV-2026-0001",
    status: "issued",
    paymentState: "partially_paid" as const,
    currency: "USD",
    subtotalMinor: 10000,
    discountMinor: 0,
    taxMinor: 825,
    totalMinor: 10825,
    grossPaidMinor: 5000,
    refundedMinor: 0,
    netPaidMinor: 5000,
    balanceDueMinor: 5825,
    issuedAt: now,
    dueAt: now,
    voidedAt: null,
    origin: "portal",
    version: 3,
    createdAt: now,
  };
  const detail = {
    ...summary,
    bundleDiscountMinor: 0,
    discountLabel: null,
    promoDiscountMinor: 0,
    promoLabel: null,
    issuerName: "Synthetic issuer",
    issuerAddress: "",
    memo: null,
    voidReason: null,
    paymentInstructions: "",
    onlinePaymentConfigured: false,
    onlinePaymentMessage: null,
    lines: [{ linePublicId: "01JTEST0000000000000000011", position: 1, description: "Synthetic service", quantity: 2, unitAmountMinor: 5000, lineTotalMinor: 10000 }],
    payments: [{ paymentPublicId: PAY, method: "wire", status: "succeeded", amountMinor: 5000, currency: "USD", reference: "WIRE-1", provider: null, notes: null, receivedAt: now, origin: "portal" }],
    refunds: [],
    canManage: true,
    canRecordPayment: true,
  };

  it("lists invoices with money in minor units and filters by status", async () => {
    session.role = "staff";
    handlers.set("compliance.invoices.admin.list", () => ({ items: [summary], nextCursor: null }));
    const user = userEvent.setup();
    const { container } = renderUi(<InvoicesAdminPage />, { path: "/admin/invoices" });
    expect((await screen.findAllByRole("link", { name: "INV-2026-0001" }))[0]).toHaveAttribute("href", `/admin/invoices/${INV}`);
    expect(screen.getByText(/Online payments and refunds are handled from the order's Refund tab and Payments settings\./)).toBeInTheDocument();
    expect(screen.queryByText(/not available in this release/i)).not.toBeInTheDocument();
    expect(screen.getAllByText("$58.25")[0]).toBeInTheDocument();
    await expectNoAxeViolations(container);
    await user.selectOptions(screen.getAllByLabelText("Status")[0]!, "paid");
    await waitFor(() => expect(callsTo("compliance.invoices.admin.list").some((c) => (c.input as { status?: string }).status === "paid")).toBe(true));
  });

  it("creates a draft invoice with lines in minor units", async () => {
    handlers.set("compliance.invoices.admin.list", () => ({ items: [], nextCursor: null }));
    handlers.set("compliance.invoices.admin.createDraft", () => ({ invoicePublicId: INV, totalMinor: 25050, currency: "USD" }));
    const user = userEvent.setup();
    const { location } = renderUi(<InvoicesAdminPage />, { path: "/admin/invoices" });
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText(/^Order ID/), ORDER);
    await user.type(within(dialog).getByLabelText("Line 1 description"), "Synthetic review");
    await user.clear(within(dialog).getByLabelText("Quantity"));
    await user.type(within(dialog).getByLabelText("Quantity"), "2");
    await user.type(within(dialog).getByLabelText("Unit price"), "125.25");
    expect(within(dialog).getAllByText("$250.50").length).toBeGreaterThan(0);
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(location.history.at(-1)).toBe(`/admin/invoices/${INV}`));
    expect(callsTo("compliance.invoices.admin.createDraft")[0]?.input).toMatchObject({ orderPublicId: ORDER, currency: "USD", lines: [{ description: "Synthetic review", quantity: 2, unitAmountMinor: 12525 }], discountMinor: 0, taxMinor: 0 });
  });

  it("shows detail, balance and the order Refund tab link, and records a manual payment with typed confirmation and a stable idempotency key", async () => {
    handlers.set("compliance.invoices.get", () => detail);
    let attempts = 0;
    handlers.set("compliance.invoices.admin.recordManualPayment", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Network hiccup");
      return { paymentPublicId: "p2" };
    });
    const user = userEvent.setup();
    const { container } = pageByPath(`/admin/invoices/${INV}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
    expect(await screen.findByRole("heading", { level: 1, name: "Invoice INV-2026-0001" })).toBeInTheDocument();
    expect(screen.getByText("Payments and refunds")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "order's Refund tab" })).toHaveAttribute("href", `/admin/orders/${ORDER}/refund`);
    expect(screen.queryByText(/not available in this release/i)).not.toBeInTheDocument();
    expect(screen.getAllByText("$58.25").length).toBeGreaterThan(0);
    expect(screen.getAllByRole("button", { name: /Download PDF/ })[0]).toBeInTheDocument();
    await expectNoAxeViolations(container);

    await user.click(screen.getByRole("button", { name: "Record payment" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByLabelText(/^Amount/)).toHaveValue("58.25");
    await user.type(within(dialog).getByLabelText(/^Reference/), "WIRE-2");
    const confirm = within(dialog).getByRole("button", { name: "Record payment" });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type INV-2026-0001 to confirm/), "INV-2026-0001");
    await expectNoAxeViolations(dialog);
    await user.click(confirm);
    expect(await within(dialog).findByText("Something went wrong. Please try again.")).toBeInTheDocument();
    await user.click(confirm);
    await waitFor(() => expect(callsTo("compliance.invoices.admin.recordManualPayment")).toHaveLength(2));
    const [first, second] = callsTo("compliance.invoices.admin.recordManualPayment").map((c) => c.input as { idempotencyKey: string; amountMinor: number; method: string });
    expect(first).toMatchObject({ invoicePublicId: INV, amountMinor: 5825, currency: "USD", method: "bank_transfer", reference: "WIRE-2" });
    expect(first!.idempotencyKey.length).toBeGreaterThanOrEqual(8);
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
  });

  it("refunds at most the refundable amount and voids only with a reason and typed confirmation", async () => {
    handlers.set("compliance.invoices.get", () => detail);
    handlers.set("compliance.invoices.admin.recordRefund", () => ({ refundPublicId: "r1" }));
    handlers.set("compliance.invoices.admin.void", () => ({ invoicePublicId: INV, status: "void", voidedAt: now }));
    const user = userEvent.setup();
    pageByPath(`/admin/invoices/${INV}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
    await user.click((await screen.findAllByRole("button", { name: "Refund payment WIRE-1" }))[0]!);
    let dialog = await screen.findByRole("alertdialog");
    await user.clear(within(dialog).getByLabelText(/^Amount/));
    await user.type(within(dialog).getByLabelText(/^Amount/), "60");
    await user.selectOptions(within(dialog).getByLabelText(/^Reason/), "OVERPAYMENT");
    await user.type(within(dialog).getByLabelText(/^Reference/), "RF-1");
    await user.type(within(dialog).getByLabelText(/to confirm/), "REFUND ORDER");
    await user.click(within(dialog).getByRole("button", { name: "Record refund" }));
    expect(await within(dialog).findByText(/from 0.01 to 50.00/)).toBeInTheDocument();
    expect(callsTo("compliance.invoices.admin.recordRefund")).toHaveLength(0);
    await user.clear(within(dialog).getByLabelText(/^Amount/));
    await user.type(within(dialog).getByLabelText(/^Amount/), "20");
    await user.click(within(dialog).getByRole("button", { name: "Record refund" }));
    await waitFor(() =>
      expect(callsTo("compliance.invoices.admin.recordRefund")[0]?.input).toMatchObject({
        paymentPublicId: PAY,
        amountMinor: 2000,
        reasonCode: "OVERPAYMENT",
        reference: "RF-1",
        currency: "USD",
        confirmationPhrase: "REFUND ORDER",
      }),
    );
    expect((callsTo("compliance.invoices.admin.recordRefund")[0]?.input as { idempotencyKey: string }).idempotencyKey.length).toBeGreaterThanOrEqual(8);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Void" }));
    dialog = await screen.findByRole("alertdialog");
    await user.type(within(dialog).getByLabelText(/to confirm/), "INV-2026-0001");
    await user.click(within(dialog).getByRole("button", { name: "Void invoice" }));
    expect(await within(dialog).findByText(/at least 3 characters/)).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(/^Reason/), "Issued in error");
    await user.click(within(dialog).getByRole("button", { name: "Void invoice" }));
    await waitFor(() => expect(callsTo("compliance.invoices.admin.void")[0]?.input).toEqual({ invoicePublicId: INV, reason: "Issued in error" }));
  });

  it("hides management actions when the server says the viewer cannot manage", async () => {
    session.role = "staff";
    handlers.set("compliance.invoices.get", () => ({ ...detail, canManage: false, canRecordPayment: false }));
    pageByPath(`/admin/invoices/${INV}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
    expect(await screen.findByRole("heading", { level: 1, name: "Invoice INV-2026-0001" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Record payment" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refund payment/ })).not.toBeInTheDocument();
  });

  it("console OrderInvoicesTab offers New invoice for this order for staff with invoices.manage and links invoices to /admin/invoices/:id", async () => {
    session.role = "staff";
    handlers.set("compliance.invoices.listForOrder", () => ({
      orderPublicId: ORDER,
      orderReference: "RP-2026-000001",
      lockState: "none",
      onlinePaymentConfigured: false,
      items: [],
    }));
    const emptyView = renderUi(
      <>
        <h1>Order RP-2026-000001</h1>
        <OrderInvoicesTab orderId={ORDER} area="console" />
      </>,
    );
    const emptyCreateLink = await screen.findByRole("link", { name: "New invoice for this order" });
    expect(emptyCreateLink).toHaveAttribute("href", `/admin/invoices?order=${ORDER}`);
    await expectNoAxeViolations(emptyView.container);
    emptyView.unmount();

    const draftSummary = {
      ...summary,
      invoicePublicId: "01JTEST0000000000000000099",
      invoiceNumber: null,
      status: "draft" as const,
      issuedAt: null,
    };
    handlers.set("compliance.invoices.listForOrder", () => ({
      orderPublicId: ORDER,
      orderReference: "RP-2026-000001",
      lockState: "none",
      onlinePaymentConfigured: false,
      items: [summary, draftSummary],
    }));
    const populatedView = renderUi(
      <>
        <h1>Order RP-2026-000001</h1>
        <OrderInvoicesTab orderId={ORDER} area="console" />
      </>,
    );
    expect(await screen.findByRole("link", { name: "INV-2026-0001" })).toHaveAttribute("href", `/admin/invoices/${INV}`);
    expect(screen.getByRole("link", { name: "Draft invoice" })).toHaveAttribute("href", `/admin/invoices/${draftSummary.invoicePublicId}`);
    expect(screen.getByRole("link", { name: "New invoice for this order" })).toHaveAttribute("href", `/admin/invoices?order=${ORDER}`);
    await expectNoAxeViolations(populatedView.container);
    populatedView.unmount();

    session.role = "customer";
    renderUi(<OrderInvoicesTab orderId={ORDER} area="console" />);
    expect(await screen.findByRole("link", { name: "INV-2026-0001" })).toHaveAttribute("href", `/admin/invoices/${INV}`);
    expect(screen.queryByRole("link", { name: "New invoice for this order" })).not.toBeInTheDocument();
  });

  it("shows staff order receipts with Send again and saves company billing profile on InvoicesAdminPage", async () => {
    const user = userEvent.setup();
    const RECEIPT = "01JTESTRECEIPT000000000001";
    handlers.set("compliance.invoices.listForOrder", () => ({
      orderPublicId: ORDER,
      orderReference: "RP-2026-000001",
      lockState: "none",
      onlinePaymentConfigured: true,
      items: [summary],
    }));
    handlers.set("compliance.receipts.admin.forOrder", () => [
      {
        receiptPublicId: RECEIPT,
        receiptNumber: "RPR-2026-000001",
        settlementKind: "provider_online",
        invoicePublicId: INV,
        paymentPublicId: PAY,
        orderPublicId: ORDER,
        orderReference: "RP-2026-000001",
        customerRef: "CUST-1",
        currency: "USD",
        subtotalMinor: 5000,
        discountMinor: 0,
        bundleDiscountMinor: 0,
        promoDiscountMinor: 0,
        promoLabel: null,
        taxMinor: 0,
        amountWaivedMinor: 0,
        amountPaidMinor: 5000,
        refundedMinor: 0,
        refundState: "none",
        paymentMethod: "provider_online",
        paymentMethodBrand: "visa",
        paymentMethodLast4: "4242",
        paymentMethodSummary: "Visa ending in 4242",
        provider: "stripe",
        providerReference: "pi_123",
        issuedAt: now,
        emailedAt: now,
        lastResentAt: null,
        resendCount: 0,
        origin: "portal",
        refundNotes: [],
      },
    ]);
    handlers.set("compliance.receipts.admin.resend", () => ({
      receiptPublicId: RECEIPT,
      receiptNumber: "RPR-2026-000001",
      resendCount: 1,
      lastResentAt: now,
    }));

    const receiptView = renderUi(
      <>
        <h1>Order RP-2026-000001</h1>
        <OrderInvoicesTab orderId={ORDER} area="console" />
      </>,
    );
    expect(await screen.findByRole("link", { name: "RPR-2026-000001" })).toHaveAttribute("href", `/admin/receipts/${RECEIPT}`);
    await user.click(screen.getByRole("button", { name: "Send again (RPR-2026-000001)" }));
    await waitFor(() =>
      expect(callsTo("compliance.receipts.admin.resend")[0]?.input).toEqual({ receiptPublicId: RECEIPT }),
    );
    await expectNoAxeViolations(receiptView.container);
    receiptView.unmount();

    handlers.set("compliance.invoices.admin.list", () => ({ items: [summary], nextCursor: null }));
    handlers.set("compliance.invoices.admin.companyProfile.get", () => ({
      issuerName: "ReadyPackets LLC",
      issuerAddress: "100 Main St",
      issuerContact: "billing@example.test",
      issuerTaxId: "EIN-12-3456789",
      issuerLogo: {
        mode: "brand" as const,
        brandPath: "/brand/readypackets-horizontal-light-500x150-v2026101502.png" as const,
      },
      paymentInstructions: "Pay by wire within 30 days.",
    }));
    handlers.set("compliance.invoices.admin.companyProfile.update", (input) => input);

    renderUi(<InvoicesAdminPage />, { path: "/admin/invoices" });
    await user.click(await screen.findByRole("button", { name: "Company profile" }));
    const dialog = await screen.findByRole("dialog", { name: "Company billing profile" });
    const nameInput = await within(dialog).findByLabelText(/^Legal company name/);
    await user.clear(nameInput);
    await user.type(nameInput, "ReadyPackets Inc.");
    await user.click(within(dialog).getByRole("button", { name: "Save company profile" }));
    await waitFor(() =>
      expect(callsTo("compliance.invoices.admin.companyProfile.update")[0]?.input).toMatchObject({
        issuerName: "ReadyPackets Inc.",
        issuerTaxId: "EIN-12-3456789",
        issuerLogo: {
          mode: "brand",
          brandPath: "/brand/readypackets-horizontal-light-500x150-v2026101502.png",
        },
      }),
    );
  });

  it("displays Order and Project across admin invoice list, admin invoice detail, admin receipt detail, and default logo option", async () => {
    const user = userEvent.setup();
    const RECEIPT = "01JTEST0000000000000000099";
    const projectTitle = "Boreal Cloud — Series B Due Diligence Packet";
    handlers.set("compliance.invoices.admin.list", () => ({
      items: [{ ...summary, orderReference: "RP-2026-004400", projectName: projectTitle }],
      nextCursor: null,
    }));
    handlers.set("compliance.invoices.admin.companyProfile.get", () => ({
      issuerName: "Ready Packets Consulting LLC",
      issuerAddress: "100 Harbor Way",
      issuerContact: "billing@example.test",
      issuerTaxId: "EIN 98-7654321",
      issuerLogo: {
        mode: "brand" as const,
        brandPath: "/brand/readypackets-horizontal-light-600x180-v2026101502.png" as const,
      },
      paymentInstructions: "Pay by wire within 30 days.",
    }));
    handlers.set("compliance.invoices.get", () => ({
      ...detail,
      orderReference: "RP-2026-004400",
      projectName: projectTitle,
    }));
    handlers.set("compliance.receipts.get", () => ({
      receiptPublicId: RECEIPT,
      receiptNumber: "RPR-2026-000099",
      settlementKind: "provider_online",
      invoicePublicId: INV,
      paymentPublicId: PAY,
      orderPublicId: ORDER,
      orderReference: "RP-2026-004400",
      projectName: projectTitle,
      customerRef: "CUST-44",
      currency: "USD",
      subtotalMinor: 5000,
      discountMinor: 0,
      bundleDiscountMinor: 0,
      promoDiscountMinor: 0,
      promoLabel: null,
      taxMinor: 0,
      amountWaivedMinor: 0,
      amountPaidMinor: 5000,
      refundedMinor: 0,
      refundState: "none",
      paymentMethod: "provider_online",
      paymentMethodBrand: "visa",
      paymentMethodLast4: "4242",
      paymentMethodSummary: "Visa ending in 4242",
      provider: "stripe",
      issuedAt: now,
      emailedAt: now,
      lastResentAt: null,
      resendCount: 0,
      canResend: true,
      origin: "portal",
      refundNotes: [],
      snapshot: {
        schemaVersion: 1,
        receiptPublicId: RECEIPT,
        receiptNumber: "RPR-2026-000099",
        settlementKind: "provider_online",
        issuedAt: now.toISOString(),
        orderPublicId: ORDER,
        orderReference: "RP-2026-004400",
        projectName: projectTitle,
        invoicePublicId: INV,
        invoiceNumber: "INV-2026-0001",
        paymentPublicId: PAY,
        company: {
          legalName: "Ready Packets Consulting LLC",
          address: "100 Harbor Way",
          contact: "billing@example.test",
          taxId: "EIN 98-7654321",
          logoMode: "brand",
          logoBrandPath: "/brand/readypackets-horizontal-light-600x180-v2026101502.png",
        },
        customer: {
          name: "Synthetic Buyer",
          email: "buyer@example.test",
          customerRef: "CUST-44",
        },
        currency: "USD",
        lines: [
          { position: 1, description: "Packet review", quantity: 1, unitAmountMinor: 5000, lineTotalMinor: 5000 },
        ],
        subtotalMinor: 5000,
        discountMinor: 0,
        bundleDiscountMinor: 0,
        discountLabel: null,
        promoDiscountMinor: 0,
        promoLabel: null,
        taxMinor: 0,
        invoiceTotalMinor: 5000,
        amountWaivedMinor: 0,
        amountPaidMinor: 5000,
        paymentMethod: "provider_online",
        paymentMethodBrand: "visa",
        paymentMethodLast4: "4242",
        provider: "stripe",
        paymentReference: "pi_4400",
        footerText: "",
      },
    }));

    const adminListView = renderUi(<InvoicesAdminPage />, { path: "/admin/invoices" });
    expect((await screen.findAllByText("RP-2026-004400")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText(projectTitle).length).toBeGreaterThanOrEqual(1);
    await user.click(screen.getByRole("button", { name: "Company profile" }));
    const profileDialog = await screen.findByRole("dialog", { name: "Company billing profile" });
    const logoSelect = await within(profileDialog).findByLabelText(/^PDF header logo/);
    expect(logoSelect).toHaveValue("brand");
    const assetSelect = await within(profileDialog).findByLabelText(/^Brand logo asset/);
    expect(assetSelect).toHaveValue("/brand/readypackets-horizontal-light-600x180-v2026101502.png");
    await expectNoAxeViolations(profileDialog);
    adminListView.unmount();

    const adminInvDetail = pageByPath(`/admin/invoices/${INV}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
    expect(await screen.findByRole("heading", { name: "Order & project" })).toBeVisible();
    expect(screen.getByRole("link", { name: "RP-2026-004400" })).toHaveAttribute(
      "href",
      `/admin/orders/${ORDER}`,
    );
    expect(screen.getAllByText(projectTitle).length).toBeGreaterThanOrEqual(1);
    await expectNoAxeViolations(adminInvDetail.container);
    adminInvDetail.unmount();

    const adminRcptDetail = pageByPath(`/admin/receipts/${RECEIPT}`, <AdminReceiptDetailPage />, "/admin/receipts/:receiptId");
    expect(await screen.findByRole("heading", { name: "Order & project" })).toBeVisible();
    expect(screen.getByRole("link", { name: "RP-2026-004400" })).toHaveAttribute(
      "href",
      `/admin/orders/${ORDER}`,
    );
    expect(screen.getAllByText(projectTitle).length).toBeGreaterThanOrEqual(1);
    await expectNoAxeViolations(adminRcptDetail.container);
    adminRcptDetail.unmount();
  });

  it("renders Check with Stripe now only for admin on issued unpaid portal invoices, prompts step-up when needed, and refetches the invoice on completion", async () => {
    const user = userEvent.setup();

    // 1. Hidden for paid, draft, void, imported, and staff viewers.
    for (const variant of [
      { role: "admin", invoice: { ...detail, status: "paid" as const, balanceDueMinor: 0, grossPaidMinor: 10825, netPaidMinor: 10825 } },
      { role: "admin", invoice: { ...detail, status: "draft" as const, invoiceNumber: null, issuedAt: null } },
      { role: "admin", invoice: { ...detail, status: "void" as const, voidReason: "Cancelled", voidedAt: now } },
      { role: "admin", invoice: { ...detail, origin: "import" as const } },
      { role: "staff", invoice: detail },
    ]) {
      session.role = variant.role;
      handlers.set("compliance.invoices.get", () => variant.invoice);
      const view = pageByPath(`/admin/invoices/${INV}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
      await screen.findByRole("heading", { name: "Order & project" });
      expect(screen.queryByRole("button", { name: "Check with Stripe now" })).not.toBeInTheDocument();
      view.unmount();
    }

    // 2. Visible for admin on an issued unpaid portal invoice; step-up + onUpdated refreshes invoice to Paid.
    session.role = "admin";
    let settled = false;
    handlers.set("compliance.invoices.get", () =>
      settled
        ? {
            ...detail,
            status: "paid" as const,
            balanceDueMinor: 0,
            grossPaidMinor: 10825,
            netPaidMinor: 10825,
          }
        : detail,
    );

    let checkAttempts = 0;
    handlers.set("payments.admin.checkWithStripeNow", () => {
      checkAttempts += 1;
      if (checkAttempts === 1) {
        throw {
          data: {
            safe: {
              domainCode: "STEP_UP_REQUIRED",
              reasonCode: "STEP_UP_FRESHNESS_EXPIRED",
              safeMessage: "Step-up authentication is required.",
              requestId: "req-stepup",
            },
          },
        };
      }
      settled = true;
      return {
        invoicePublicId: INV,
        checkedCount: 1,
        booked: true,
        alreadyPaid: false,
        reasonCode: "BOOKED",
        receiptPublicId: "01JTESTRECEIPT000000000077",
      };
    });

    const stepUpCalls: unknown[] = [];
    const api = fakeAuthApi({
      assuranceState: async () => ({
        mfaEnrolled: true,
        recoveryCodesAcknowledged: true,
        totpEnrolled: true,
        passkeyCount: 0,
        recoveryCodesRemaining: 8,
      }),
      stepUp: async (input) => {
        stepUpCalls.push(input);
        return { ok: true as const };
      },
    });

    const view = renderUi(<Route path="/admin/invoices/:invoiceId"><InvoiceDetailPage /></Route>, {
      path: `/admin/invoices/${INV}`,
      api,
    });

    const checkBtn = await screen.findByRole("button", { name: "Check with Stripe now" });
    expect(checkBtn).toBeVisible();
    await expectNoAxeViolations(view.container);

    const getCallsBefore = callsTo("compliance.invoices.get").length;
    await user.click(checkBtn);

    const stepUpDialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(within(stepUpDialog).getByLabelText(/^Password/), "Synthet!c-Admin-Pass-2026");
    await user.type(within(stepUpDialog).getByLabelText(/^6-digit code/), "123456");
    await user.click(within(stepUpDialog).getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(callsTo("payments.admin.checkWithStripeNow")).toHaveLength(2));
    expect(callsTo("payments.admin.checkWithStripeNow")[1]?.input).toEqual({ invoicePublicId: INV });
    expect(stepUpCalls).toHaveLength(1);

    await waitFor(() =>
      expect(callsTo("compliance.invoices.get").length).toBeGreaterThan(getCallsBefore),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Check with Stripe now" })).not.toBeInTheDocument(),
    );
    // WCAG 2.4.3: opener ("Check with Stripe now") unmounted on paid refetch; focus moves to the stable Invoice actions group.
    await waitFor(() =>
      expect(screen.getByRole("group", { name: "Invoice actions" })).toHaveFocus(),
    );
    await expectNoAxeViolations(view.container);
  });

  it("labels In trash and Deleted order rows on InvoicesAdminPage and renders EmailLink + frozen snapshots on kept views", async () => {
    const trashedInvId = "01J00000000000000000000081";
    const deletedInvId = "01J00000000000000000000082";
    const RECEIPT = "01J00000000000000000000083";

    handlers.set("compliance.invoices.admin.list", () => ({
      items: [
        {
          ...summary,
          invoicePublicId: trashedInvId,
          invoiceNumber: "INV-2026-0081",
          orderReference: "RP-2026-ICEQ81",
          projectName: "Ice Queen",
          orderLifecycleState: "trashed" as const,
        },
        {
          ...summary,
          invoicePublicId: deletedInvId,
          invoiceNumber: "INV-2026-0082",
          orderReference: "RP-2026-ICEQ82",
          projectName: "Deleted order",
          status: "paid" as const,
          balanceDueMinor: 0,
          orderLifecycleState: "deleted" as const,
        },
      ],
      nextCursor: null,
    }));

    const listView = renderUi(<InvoicesAdminPage />, { path: "/admin/invoices" });
    expect((await screen.findAllByText("In trash")).length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Deleted order").length).toBeGreaterThanOrEqual(2);
    await expectNoAxeViolations(listView.container);
    listView.unmount();

    handlers.set("compliance.invoices.get", () => ({
      ...detail,
      invoicePublicId: deletedInvId,
      invoiceNumber: "INV-2026-0082",
      orderReference: "RP-2026-ICEQ82",
      projectName: "Deleted order",
      status: "paid" as const,
      balanceDueMinor: 0,
      grossPaidMinor: 10825,
      netPaidMinor: 10825,
      canManage: false,
      canRecordPayment: false,
      orderLifecycleState: "deleted" as const,
      issuerContact: "billing@example.test",
      buyer: {
        name: "Zeus Greene",
        email: "zeus.greene@example.test",
        customerRef: "RPCUS-A1B2CJJG5",
      },
    }));

    const invView = pageByPath(`/admin/invoices/${deletedInvId}`, <InvoiceDetailPage />, "/admin/invoices/:invoiceId");
    expect((await screen.findAllByText("Deleted order")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("link", { name: "RP-2026-ICEQ82" })).not.toBeInTheDocument();
    expect(screen.getByText("Zeus Greene")).toBeVisible();
    expect(screen.getByText("RPCUS-A1B2CJJG5")).toBeVisible();
    const buyerEmailLink = screen.getByRole("link", { name: "zeus.greene@example.test" });
    expect(buyerEmailLink).toHaveAttribute("href", "mailto:zeus.greene@example.test");
    expect(buyerEmailLink).toHaveAttribute("data-rp-email-link", "");
    const issuerEmailLink = screen.getByRole("link", { name: "billing@example.test" });
    expect(issuerEmailLink).toHaveAttribute("href", "mailto:billing@example.test");
    await expectNoAxeViolations(invView.container);
    invView.unmount();

    handlers.set("compliance.receipts.get", () => ({
      receiptPublicId: RECEIPT,
      receiptNumber: "RPR-2026-000083",
      settlementKind: "provider_online",
      invoicePublicId: deletedInvId,
      paymentPublicId: PAY,
      orderPublicId: ORDER,
      orderReference: "RP-2026-ICEQ82",
      projectName: "Deleted order",
      orderLifecycleState: "deleted" as const,
      customerRef: "RPCUS-A1B2CJJG5",
      currency: "USD",
      subtotalMinor: 5000,
      discountMinor: 0,
      bundleDiscountMinor: 0,
      promoDiscountMinor: 0,
      promoLabel: null,
      taxMinor: 0,
      amountWaivedMinor: 0,
      amountPaidMinor: 5000,
      refundedMinor: 0,
      refundState: "none",
      paymentMethod: "provider_online",
      paymentMethodBrand: "visa",
      paymentMethodLast4: "4242",
      paymentMethodSummary: "Visa ending in 4242",
      provider: "stripe",
      issuedAt: now,
      emailedAt: now,
      lastResentAt: null,
      resendCount: 0,
      canResend: false,
      origin: "portal",
      refundNotes: [],
      snapshot: {
        schemaVersion: 1,
        receiptPublicId: RECEIPT,
        receiptNumber: "RPR-2026-000083",
        settlementKind: "provider_online",
        issuedAt: now.toISOString(),
        orderPublicId: ORDER,
        orderReference: "RP-2026-ICEQ82",
        projectName: "Deleted order",
        invoicePublicId: deletedInvId,
        invoiceNumber: "INV-2026-0082",
        paymentPublicId: PAY,
        company: {
          legalName: "Ready Packets Synthetic LLC",
          address: "100 Harbor Way",
          contact: "billing@example.test",
          taxId: "SYN-99-1234567",
          logoMode: "brand",
          logoBrandPath: "/brand/readypackets-horizontal-light-600x180-v2026101502.png",
        },
        customer: {
          name: "Zeus Greene",
          email: "zeus.greene@example.test",
          customerRef: "RPCUS-A1B2CJJG5",
        },
        currency: "USD",
        lines: [
          { position: 1, description: "Packet review", quantity: 1, unitAmountMinor: 5000, lineTotalMinor: 5000 },
        ],
        subtotalMinor: 5000,
        discountMinor: 0,
        bundleDiscountMinor: 0,
        discountLabel: null,
        promoDiscountMinor: 0,
        promoLabel: null,
        taxMinor: 0,
        invoiceTotalMinor: 5000,
        amountWaivedMinor: 0,
        amountPaidMinor: 5000,
        paymentMethod: "provider_online",
        paymentMethodBrand: "visa",
        paymentMethodLast4: "4242",
        provider: "stripe",
        paymentReference: "pi_synthetic_83",
        footerText: "",
      },
    }));

    const rcptView = pageByPath(`/admin/receipts/${RECEIPT}`, <AdminReceiptDetailPage />, "/admin/receipts/:receiptId");
    expect((await screen.findAllByText("Deleted order")).length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("link", { name: "RP-2026-ICEQ82" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "zeus.greene@example.test" })).toHaveAttribute(
      "href",
      "mailto:zeus.greene@example.test",
    );
    expect(screen.getByRole("link", { name: "billing@example.test" })).toHaveAttribute(
      "href",
      "mailto:billing@example.test",
    );
    await expectNoAxeViolations(rcptView.container);
    rcptView.unmount();
  });

  it("opens step-up prompt and then BulkPoliciesDialog when clicking Add policies from files during verification required", async () => {
    let verified = false;
    const stepUpError = Object.assign(new Error("Verification required"), {
      data: { safe: { domainCode: "STEP_UP_REQUIRED", reasonCode: "STEP_UP_REQUIRED", safeMessage: "Verification required.", requestId: "req_1" } },
    });
    handlers.set("compliance.policies.admin.listDocuments", () => {
      if (!verified) throw stepUpError;
      return [];
    });
    const api = fakeAuthApi({
      assuranceState: async () => ({
        mfaEnrolled: true,
        recoveryCodesAcknowledged: true,
        totpEnrolled: true,
        passkeyCount: 0,
        recoveryCodesRemaining: 8,
      }),
      stepUp: vi.fn(async () => {
        verified = true;
        return { ok: true as const };
      }),
    });
    const user = userEvent.setup();
    renderUi(<PoliciesAdminPage />, { path: "/admin/policies", api });
    expect(await screen.findByText("Verification required")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Add policies from files" }));
    const stepUpDialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
    await user.type(within(stepUpDialog).getByLabelText(/^Password/), "SyntheticPass123!");
    await user.type(within(stepUpDialog).getByLabelText(/^6-digit code/), "123456");
    await user.click(within(stepUpDialog).getByRole("button", { name: "Verify" }));

    expect(await screen.findByRole("dialog", { name: "Add policies from files" })).toBeInTheDocument();
  });
});
