import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { ReactElement } from "react";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { MaintenanceBanner } from "@/app/shell/common";
import type { AuthApi } from "@/lib/authApi";
import { TRPCProvider } from "@/lib/trpc";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import MaintenancePage from "@/features/jobs/pages/MaintenancePage";
import { BACKUPS_OUTCOMES } from "@shared/factoryResetOutcomes";
import { describeEffectiveBackups, describeEvidenceDelivery, type PreviewView, type Readiness, type RunView } from "./api";
import { RunReportPanel } from "./components/RunReportPanel";
import FactoryResetPage from "./pages/FactoryResetPage";
import FactoryResetReportPage from "./pages/FactoryResetReportPage";

class FakeTrpcError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly safe: {
      domainCode: string;
      reasonCode: string;
      safeMessage: string;
      requestId: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(safe.safeMessage);
  }
}

function renderConsole(
  page: ReactElement,
  records: Record<string, (input: unknown) => unknown>,
  path = "/admin/factory-reset",
  api?: AuthApi,
) {
  const queryClient = createTestQueryClient();
  const client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: "https://portal.example.test/rpc",
        transformer: superjson,
        fetch: async (request, init) => {
          const url = new URL(String(request));
          const data = JSON.parse((typeof init?.body === "string" ? init.body : url.searchParams.get("input")) || "{}") as
            Record<string, Parameters<typeof superjson.deserialize>[0]>;
          const paths = url.pathname.slice("/rpc/".length).split(",");
          let status = 200;
          const result = paths.map((p, index) => {
            const respond = records[p];
            if (!respond) throw new Error(`Unexpected test request: ${p}`);
            const input = data[index] === undefined ? undefined : superjson.deserialize(data[index]!);
            try {
              return { result: { data: superjson.serialize(respond(input)) } };
            } catch (err) {
              if (err instanceof FakeTrpcError) {
                status = err.httpStatus;
                return {
                  error: superjson.serialize({
                    message: err.safe.safeMessage,
                    code: -32000,
                    data: { code: "BAD_REQUEST", httpStatus: err.httpStatus, path: p, safe: err.safe },
                  }),
                };
              }
              throw err;
            }
          });
          return Response.json(result, { status });
        },
      }),
    ],
  });
  return renderUi(page, {
    queryClient,
    path,
    api,
    wrapper: (ui) => (
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        {ui}
      </TRPCProvider>
    ),
  });
}

const readyFixture: Readiness = {
  checks: [
    { code: "LOCAL_SESSION_REQUIRED", ok: true, plainReason: "Signed in with local administrator password and authenticator." },
    { code: "MAINTENANCE_REQUIRED", ok: true, plainReason: "Worker maintenance is on and queue is drained." },
    { code: "CUSTOMER_MAINTENANCE_REQUIRED", ok: true, plainReason: "Customer maintenance notice is active." },
    { code: "LEGAL_HOLD_PRESENT", ok: true, plainReason: "No active legal or retention holds block reset." },
  ],
  canPreview: true,
  openRun: null,
  installationKind: "native",
};

const blockedReadinessFixture: Readiness = {
  checks: [
    { code: "MAINTENANCE_REQUIRED", ok: false, plainReason: "Turn on worker maintenance and drain running jobs first." },
    { code: "LEGAL_HOLD_PRESENT", ok: false, plainReason: "Resolve 2 active legal holds before factory reset." },
  ],
  canPreview: false,
  openRun: null,
  installationKind: "native",
};

const futureIso = (minutesFromNow: number) => new Date(Date.now() + minutesFromNow * 60_000).toISOString();

const previewFixture: PreviewView = {
  options: { staff: true, backups: false, configuration: true },
  removed: [
    { category: "customers", label: "Customers", count: 42 },
    { category: "staff_erased_in_place", label: "Staff erased in place", count: 2 },
    { category: "orders", label: "Orders", count: 120 },
  ],
  kept: [
    { category: "other_rows", label: "Audit log events", count: 980 },
  ],
  resetByConfiguration: [
    { category: "configuration", label: "Storefront and workflow settings", count: 14 },
  ],
  stays: [
    "Audit log history and tamper-evident chain",
    "Administrator accounts and local MFA factors",
  ],
  external: [
    { label: "Stripe payment records", count: 18 },
    { label: "External SIEM archives", count: null },
  ],
  administratorsKept: { total: 3, disabled: 1, trashed: 0, losingAccess: 1 },
  evidence: {
    mailRecipients: 2,
    otherRecipients: 1,
    siemDestinations: 1,
    offBoxEvidence: true,
    recentChannelChanges: 1,
  },
  lastVerifiedBackupAt: "2026-12-22T09:00:00.000Z",
  backupRecommendation: "Take and verify a fresh backup before scheduling a factory reset.",
  requiredAcknowledgements: ["evidence_exported", "evidence_channels_changed"],
  confirmationHost: "portal.example.test",
  cancelWindowMinutes: 10,
  previewToken: "tok_preview_r21_001",
  expiresAt: futureIso(15),
};

const scheduledRunFixture: RunView = {
  runId: "run_01J_scheduled",
  state: "scheduled",
  stage: null,
  stageIndex: 0,
  stageCount: 16,
  options: { staff: true, backups: false, configuration: true },
  confirmedAt: new Date().toISOString(),
  windowEndsAt: futureIso(10),
  startDeadline: futureIso(70),
  startedAt: null,
  finishedAt: null,
  actingAdministrator: { publicId: "adm_01", isYou: true },
  lease: { held: false, byYou: false, expiresAt: null },
  removed: [],
  notRemoved: [],
  evidence: {
    state: "sent",
    mail: { recipients: 2, sent: 2, failed: 0, otherThanActor: 1 },
    siem: [{ destinationName: "Primary SIEM", status: "delivered" }],
  },
  spool: [{ destinationName: "Primary SIEM", state: "spooled" }],
  lastReasonCode: null,
  plainStatus: "Factory reset is scheduled. The 10-minute cancel window is open.",
  can: { cancel: true, start: false, continue: false, abandon: false },
  abandonedBy: null,
  external: [{ label: "Stripe payment records", count: 18 }],
  notices: ["No data is deleted until the cancel window ends and you start the reset."],
};

const pausedRunFixture: RunView = {
  ...scheduledRunFixture,
  runId: "run_01J_paused",
  state: "paused",
  stage: "orders",
  stageIndex: 3,
  stageCount: 16,
  startedAt: "2026-12-22T10:15:00.000Z",
  lease: { held: true, byYou: true, expiresAt: futureIso(2) },
  plainStatus: "Paused after stage 3. Continue to process the next stage or abandon.",
  can: { cancel: false, start: false, continue: true, abandon: true },
};

const abandonedReportFixture: RunView = {
  ...pausedRunFixture,
  runId: "run_01J_abandoned",
  state: "abandoned",
  finishedAt: "2026-12-22T10:22:00.000Z",
  lease: { held: false, byYou: false, expiresAt: null },
  removed: [
    { category: "customers", label: "Customers", count: 42 },
    { category: "orders", label: "Orders", count: 120 },
  ],
  notRemoved: [
    { category: "file_objects", label: "Storage objects", count: 3, reason: "still_referenced" },
    { category: "invoices", label: "Invoices", count: 1, reason: "held" },
  ],
  plainStatus: "A reset was abandoned at stage 3. Maintenance remains on.",
  can: { cancel: false, start: false, continue: false, abandon: false },
  abandonedBy: "host_operator",
};

describe("Factory reset screens (Increment 25)", () => {
  it("blocks preview when readiness checks fail and defaults all optional scopes to off", async () => {
    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => blockedReadinessFixture,
    });

    expect(await screen.findByText("Turn on worker maintenance and drain running jobs first.")).toBeInTheDocument();
    expect(screen.getByText("Resolve 2 active legal holds before factory reset.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview factory reset" })).toBeDisabled();

    const checkboxes = screen.getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(3);
    for (const box of checkboxes) {
      expect(box).not.toBeChecked();
    }

    await expectNoAxeViolations(container);
  });

  it("runs preview with B1.5 honest wording, requires acknowledgements and typed host, and schedules via step-up", async () => {
    const user = userEvent.setup();
    const previewSpy = vi.fn((_input?: unknown) => previewFixture);
    const confirmSpy = vi.fn((_input?: unknown) => scheduledRunFixture);
    let currentReadiness: Readiness = readyFixture;

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => currentReadiness,
      "factoryReset.current": () => currentReadiness.openRun,
      "factoryReset.preview": previewSpy,
      "factoryReset.confirm": (input) => {
        currentReadiness = { ...readyFixture, canPreview: false, openRun: scheduledRunFixture };
        return confirmSpy(input);
      },
    });

    await screen.findByText("Signed in with local administrator password and authenticator.");
    await user.click(screen.getByRole("checkbox", { name: /Remove staff accounts/i }));
    await user.click(screen.getByRole("checkbox", { name: /Reset configuration to shipped defaults/i }));
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    expect(await screen.findByText(/Customers: erased\. An empty placeholder row with no personal data remains so that old customer IDs are never reissued\./)).toBeInTheDocument();
    expect(screen.getByText(/Staff erased in place: erased\. An empty placeholder row with no personal data remains/)).toBeInTheDocument();
    expect(screen.getByText(/Session restrictions return to the shipped default \(off\)/i)).toBeInTheDocument();
    expect(previewSpy).toHaveBeenCalledWith({ options: { staff: true, backups: false, configuration: true } });

    const scheduleButton = screen.getByRole("button", { name: "Schedule factory reset" });
    expect(scheduleButton).toBeDisabled();

    // Check required acknowledgements (including evidence_channels_changed).
    await user.click(screen.getByRole("checkbox", { name: /I have exported any issued invoices/i }));
    await user.click(screen.getByRole("checkbox", { name: /I have reviewed recent changes to mail or SIEM destinations/i }));
    expect(scheduleButton).toBeDisabled();

    // Type canonical host (case-insensitive).
    await user.type(screen.getByLabelText(/Type the canonical host name/i), "PORTAL.EXAMPLE.TEST");
    expect(scheduleButton).toBeEnabled();

    await expectNoAxeViolations(container);

    await user.click(scheduleButton);

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledWith({
        previewToken: "tok_preview_r21_001",
        confirmationHost: "PORTAL.EXAMPLE.TEST",
        acknowledgements: {
          evidence_exported: true,
          evidence_channels_changed: true,
        },
      });
    });

    expect(await screen.findByText(/Factory reset is scheduled/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel reset" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Start reset" })).toBeDisabled();
  });

  it("handles PREVIEW_STALE cleanly on confirm and offers a refresh button", async () => {
    const user = userEvent.setup();
    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => previewFixture,
      "factoryReset.confirm": () => {
        throw new FakeTrpcError(409, {
          domainCode: "PREVIEW_STALE",
          reasonCode: "PREVIEW_STALE",
          safeMessage: "The data changed since you looked. Review the new preview.",
          requestId: "req_stale",
        });
      },
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    await screen.findByLabelText(/Type the canonical host name/i);

    await user.click(screen.getByRole("checkbox", { name: /I have exported any issued invoices/i }));
    await user.click(screen.getByRole("checkbox", { name: /I have reviewed recent changes to mail or SIEM destinations/i }));
    await user.type(screen.getByLabelText(/Type the canonical host name/i), "portal.example.test");
    await user.click(screen.getByRole("button", { name: "Schedule factory reset" }));

    expect(await screen.findByText("The data changed since you looked. Review the new preview.")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Refresh preview" }).length).toBeGreaterThanOrEqual(1);
  });

  it("renders paused stage progress, lease status, continue, and typed-host abandon controls", async () => {
    const user = userEvent.setup();
    const continueSpy = vi.fn(() => pausedRunFixture);
    const abandonSpy = vi.fn(() => abandonedReportFixture);

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun: pausedRunFixture }),
      "factoryReset.current": () => pausedRunFixture,
      "factoryReset.continue": continueSpy,
      "factoryReset.abandon": abandonSpy,
    });

    expect(await screen.findByRole("progressbar", { name: "Factory reset progress" })).toHaveAttribute("aria-valuenow", "4");
    expect(screen.getByText(/Stage 4 of 16/)).toBeInTheDocument();
    expect(screen.getByText(/Held by you/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Continue reset" }));
    await waitFor(() => expect(continueSpy).toHaveBeenCalledWith({ runId: "run_01J_paused" }));

    await user.click(screen.getByRole("button", { name: "Abandon reset" }));
    await user.type(screen.getByLabelText(/Type this installation's canonical host name to abandon/i), "portal.example.test");
    await user.click(screen.getByRole("button", { name: "Confirm abandon" }));

    await waitFor(() =>
      expect(abandonSpy).toHaveBeenCalledWith({ runId: "run_01J_paused", confirmationHost: "portal.example.test" }),
    );
    await expectNoAxeViolations(container);
  });

  it("renders the final report page with honest wording, notRemoved reasons, and host_operator attribution", async () => {
    const { container } = renderConsole(
      <Route path="/admin/factory-reset/report/:runId" component={FactoryResetReportPage} />,
      {
        "factoryReset.report": () => abandonedReportFixture,
      },
      "/admin/factory-reset/report/run_01J_abandoned",
    );

    expect(await screen.findByText(/Customers: erased\. An empty placeholder row with no personal data remains/)).toBeInTheDocument();
    expect(screen.getByText(/Still referenced by a kept record/)).toBeInTheDocument();
    expect(screen.getByText(/Under legal or retention hold/)).toBeInTheDocument();
    expect(screen.getAllByText(/Host operator/).length).toBeGreaterThanOrEqual(1);

    await expectNoAxeViolations(container);
  });

  it("shows the factory reset gate lock on MaintenancePage and MaintenanceBanner (D10.5)", async () => {
    renderConsole(<MaintenancePage />, {
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => ({ total: 0, byType: [], jobs: [], truncated: false, batchMax: 100 }),
      "jobs.admin.customerMaintenance": () => ({
        enabled: true,
        message: "Maintenance",
        startsAt: null,
        endsAt: null,
        active: true,
        phase: "active",
        version: 1,
      }),
      "jobs.admin.maintenance": () => ({
        active: true,
        running: 0,
        unresolved: 0,
        state: "queue_drained",
        factoryReset: { state: "running", stage: "orders", stageIndex: 3, stageCount: 16 },
      }),
    }, "/admin/maintenance");

    expect(await screen.findByText("Factory reset holds the system gate")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "End maintenance" })).toBeDisabled();

    const api = fakeAuthApi({
      maintenanceBanner: async () => ({
        active: true,
        message: "Maintenance is active.",
        factoryReset: { state: "running", stage: "orders", stageIndex: 3, stageCount: 16 },
      }),
    });
    renderUi(<MaintenanceBanner />, { api });
    expect(await screen.findByText(/Factory reset is in progress \(stage 3 of 16\)/)).toBeInTheDocument();
  });

  it("warns on only_recent_channels evidence independence (L-I) and requires no_off_box_evidence acknowledgement", async () => {
    const user = userEvent.setup();
    const recentOnlyPreview: PreviewView = {
      ...previewFixture,
      evidence: {
        ...previewFixture.evidence,
        offBoxEvidence: false,
        independence: "only_recent_channels",
      },
      requiredAcknowledgements: ["evidence_exported", "no_off_box_evidence"],
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => recentOnlyPreview,
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    expect(
      await screen.findByText(
        "The only channels outside this server were added or changed in the last 24 hours, so they do not count as independent evidence.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", {
        name: /only channels outside this server were added or changed in the last 24 hours/i,
      }),
    ).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it("drives Cancel reset strictly from can.cancel even after window close while evidence is pending (L-H)", async () => {
    const pendingEvidencePastWindow: RunView = {
      ...scheduledRunFixture,
      windowEndsAt: new Date(Date.now() - 60_000).toISOString(),
      evidence: {
        ...scheduledRunFixture.evidence,
        state: "pending",
      },
      can: { cancel: true, start: false, continue: false, abandon: false },
    };

    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun: pendingEvidencePastWindow }),
      "factoryReset.current": () => pendingEvidencePastWindow,
    });

    expect(await screen.findByRole("button", { name: "Cancel reset" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Start reset" })).toBeDisabled();
  });

  it("polls read-only current to recover when confirm times out at a proxy (N-n)", async () => {
    const user = userEvent.setup();
    let currentRun: RunView | null = null;

    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => currentRun,
      "factoryReset.preview": () => previewFixture,
      "factoryReset.confirm": () => {
        currentRun = scheduledRunFixture;
        throw new Error("Gateway timeout");
      },
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    await screen.findByLabelText(/Type the canonical host name/i);

    await user.click(screen.getByRole("checkbox", { name: /I have exported any issued invoices/i }));
    await user.click(screen.getByRole("checkbox", { name: /I have reviewed recent changes to mail or SIEM destinations/i }));
    await user.type(screen.getByLabelText(/Type the canonical host name/i), "portal.example.test");
    await user.click(screen.getByRole("button", { name: "Schedule factory reset" }));

    expect(await screen.findByText(/Factory reset is scheduled/i)).toBeInTheDocument();
  });

  it("renders SIEM_SPOOL_INCOMPLETE, generalised AUDIT_SEAL_INCOMPLETE, and sentence counts_json.notices", async () => {
    const failedSpoolRun: RunView = {
      ...scheduledRunFixture,
      state: "failed",
      stage: "objects_sweep",
      stageIndex: 3,
      lastReasonCode: "SIEM_SPOOL_INCOMPLETE",
      plainStatus: "The audit log could not be queued for every enabled SIEM destination, so the next stage did not start.",
      can: { cancel: false, start: false, continue: true, abandon: true },
      notices: [
        "This reset also cleared the mail settings. Set up mail again before the notices can be sent.",
      ],
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun: failedSpoolRun }),
      "factoryReset.current": () => failedSpoolRun,
    });

    expect(
      await screen.findByText(/could not be queued for every enabled SIEM destination/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/This reset also cleared the mail settings\. Set up mail again before the notices can be sent\./i),
    ).toBeInTheDocument();

    const { REASON_FALLBACK_MESSAGES } = await import("./api");
    expect(REASON_FALLBACK_MESSAGES.SIEM_SPOOL_INCOMPLETE).toMatch(/SIEM destination/i);
    expect(REASON_FALLBACK_MESSAGES.AUDIT_SEAL_INCOMPLETE).not.toMatch(/confirmation event/i);
    expect(REASON_FALLBACK_MESSAGES.RESET_BUSY).toBe("Another change was being saved at the same moment. Try again.");

    await expectNoAxeViolations(container);
  });

  it("shows the mailSettingsReset warning notice before confirm when configuration reset is selected", async () => {
    const user = userEvent.setup();
    const mailResetPreview: PreviewView = {
      ...previewFixture,
      options: { ...previewFixture.options, configuration: true },
      mailSettingsReset: true,
      mailSettingsResetNotice:
        "This reset also cleared the mail settings, so completion notices cannot be sent until mail is set up again.",
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => mailResetPreview,
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    expect(
      await screen.findByText(
        "This reset will also clear the mail settings, so completion notices cannot be sent until mail is set up again.",
      ),
    ).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it("shows preview.backupsNotice before confirm for both backups=false and backups=true (N-25t)", async () => {
    const user = userEvent.setup();
    const keptText =
      "Backup archives on this server are kept and still contain the erased customers and orders. Restoring one, or running a restore drill from one, brings that data back: into a scratch database for a drill, into the live database for a real restore. Off-server backup copies are never touched by a reset; deal with them separately.";
    const deletedText =
      "The backup archives the portal lists on this server, including pre-upgrade backups, are deleted. Copies you made outside the portal and off-server backup copies are never touched by a reset and may still contain the erased customers and orders; deal with them separately.";

    const { container, unmount } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => ({
        ...previewFixture,
        options: { ...previewFixture.options, backups: false },
        backupsNotice: keptText,
      }),
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    expect(
      screen.getByText(
        "Native installations only. Deletes the backup archive files the portal lists on this server, including pre-upgrade backups. Copies stored outside this server and copies made outside the portal are not touched. Refused if any unreleased legal hold exists.",
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    expect(await screen.findByText(keptText)).toBeInTheDocument();
    await expectNoAxeViolations(container);
    unmount();

    const deletedRun = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => ({
        ...previewFixture,
        options: { ...previewFixture.options, backups: true },
        backupsNotice: deletedText,
      }),
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    expect(await screen.findByText(deletedText)).toBeInTheDocument();
    await expectNoAxeViolations(deletedRun.container);
  });

  it("shows Delete local backup archives on native installs and hides it on Docker installs (D7.2 / D14)", async () => {
    const user = userEvent.setup();
    const nativeRender = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, installationKind: "native" as const }),
      "factoryReset.current": () => null,
    });

    const nativeCheckbox = await screen.findByRole("checkbox", { name: "Delete local backup archives" });
    expect(nativeCheckbox).not.toBeChecked();
    expect(
      screen.getByText(
        "Native installations only. Deletes the backup archive files the portal lists on this server, including pre-upgrade backups. Copies stored outside this server and copies made outside the portal are not touched. Refused if any unreleased legal hold exists.",
      ),
    ).toBeInTheDocument();
    await expectNoAxeViolations(nativeRender.container);
    nativeRender.unmount();

    const previewSpy = vi.fn(() => ({
      ...previewFixture,
      options: { staff: false, backups: false, configuration: false },
    }));
    const dockerRender = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, installationKind: "docker" as const }),
      "factoryReset.current": () => null,
      "factoryReset.preview": previewSpy,
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    expect(screen.queryByRole("checkbox", { name: "Delete local backup archives" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Remove staff accounts" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Reset configuration to shipped defaults" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    await waitFor(() => {
      expect(previewSpy).toHaveBeenCalledWith({
        options: { staff: false, backups: false, configuration: false },
      });
    });
    await expectNoAxeViolations(dockerRender.container);
  });

  it("D3 + D5 + N-25z + D12: renders lastRun link, honest evidence summaries (delivered_not_counted / not_completed + notCounted), and effectiveOptions.backups", async () => {
    const expiredRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_exp_01",
      state: "expired",
      startedAt: null,
      finishedAt: "2026-12-23T20:10:00.000Z",
      options: { staff: false, backups: true, configuration: false },
      effectiveOptions: { staff: false, configuration: false, backups: "kept" },
      evidence: {
        state: "pending",
        summary: "not_completed",
        notCounted: { mail: 1, siem: 0 },
        mail: { recipients: 1, sent: 0, failed: 0, otherThanActor: 0 },
        siem: [],
      },
      spool: [],
      plainStatus: "The start deadline passed before the reset started.",
    };

    const readinessRender = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({
        ...readyFixture,
        openRun: null,
        lastRun: {
          runId: "run_exp_01",
          state: "expired",
          finishedAt: "2026-12-23T20:10:00.000Z",
        },
      }),
      "factoryReset.current": () => null,
    });

    await screen.findByText(/Latest factory reset run: expired/i);
    const reportLink = screen.getByRole("link", { name: "View report" });
    expect(reportLink).toHaveAttribute("href", "/admin/factory-reset/report/run_exp_01");
    expect(reportLink.className).toContain("min-h-11");
    readinessRender.unmount();

    const reportRender = renderUi(
      <main>
        <RunReportPanel run={expiredRun} />
      </main>,
    );
    expect(screen.getByText("Options selected")).toBeInTheDocument();
    expect(screen.getByText("Delete local backups")).toBeInTheDocument();
    expect(screen.getByText("Backups")).toBeInTheDocument();
    expect(screen.getByText("Backups were not deleted (deletion was requested)")).toBeInTheDocument();
    expect(screen.getAllByText("Not completed").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/1 delivery was sent on channels changed within 24 hours/i)).toBeInTheDocument();
    expect(screen.getByText("Reset did not start, so no audit entries were queued for SIEM.")).toBeInTheDocument();
    reportRender.unmount();

    const partlyDeletedRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_part_03",
      state: "abandoned",
      options: { staff: false, backups: true, configuration: false },
      effectiveOptions: { staff: false, configuration: false, backups: "partly_deleted" },
      removed: [{ category: "backups", label: "Local backup archives", count: 3 }],
    };
    const partlyRender = renderUi(
      <main>
        <RunReportPanel run={partlyDeletedRun} />
      </main>,
    );
    expect(
      screen.getByText("Some backup archives were deleted before the run stopped (3 archives removed)"),
    ).toBeInTheDocument();
    partlyRender.unmount();

    const dockerDeliveredRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_doc_02",
      state: "completed",
      options: { staff: false, backups: true, configuration: true },
      effectiveOptions: { staff: false, configuration: true, backups: "skipped_docker" },
      evidence: {
        state: "none_acknowledged",
        summary: "delivered_not_counted",
        notCounted: { mail: 1, siem: 1 },
        mail: { recipients: 1, sent: 1, failed: 0, otherThanActor: 0 },
        siem: [{ destinationName: "SIEM A", status: "delivered" }],
      },
    };
    const dockerRunRender = renderUi(
      <main>
        <RunReportPanel run={dockerDeliveredRun} />
      </main>,
    );
    expect(
      screen.getByText(/Backups were not deleted; skipped on Docker installation \(deletion was requested\)/i),
    ).toBeInTheDocument();
    expect(screen.getAllByText("Sent, no independent external evidence (acknowledged)").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/2 deliveries were sent on channels changed within 24 hours/i)).toBeInTheDocument();
    dockerRunRender.unmount();

    const unknownValuesRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_unk_04",
      state: "completed",
      effectiveOptions: {
        staff: false,
        configuration: false,
        backups: "future_backups_state" as RunView["effectiveOptions"] extends { backups: infer B } ? B : never,
      },
      evidence: {
        ...scheduledRunFixture.evidence,
        summary: "future_evidence_state" as NonNullable<RunView["evidence"]["summary"]>,
      },
    };
    renderUi(
      <main>
        <RunReportPanel run={unknownValuesRun} />
      </main>,
    );
    expect(screen.getByText("Backup archive outcome could not be determined")).toBeInTheDocument();
    expect(screen.getAllByText("Evidence delivery status could not be determined").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText(/future_backups_state/)).not.toBeInTheDocument();
    expect(screen.queryByText(/future_evidence_state/)).not.toBeInTheDocument();

    for (const outcome of BACKUPS_OUTCOMES) {
      const label = describeEffectiveBackups(outcome, true, 2);
      expect(label).not.toBe("Backup archive outcome could not be determined");
      expect(label.toLowerCase()).not.toContain("cancelled");
    }
    expect(
      describeEvidenceDelivery({ ...expiredRun.evidence, summary: "not_completed" }, { liveRun: true }).label,
    ).toBe("Delivery pending");
  });

  it("D9 + D14: surfaces WINDOW_OPEN windowEndsAt timestamp and enforces 44px Try again button on readiness error", async () => {
    const user = userEvent.setup();
    const errRender = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => {
        throw new FakeTrpcError(500, {
          domainCode: "INTERNAL",
          reasonCode: "INTERNAL",
          safeMessage: "Temporary network error",
          requestId: "req_err_01",
        });
      },
      "factoryReset.current": () => null,
    });
    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    expect(retryBtn.className).toContain("min-h-11");
    expect(retryBtn.className).toContain("min-w-11");
    errRender.unmount();

    const openRun: RunView = {
      ...scheduledRunFixture,
      state: "scheduled",
      can: { cancel: true, start: true, continue: false, abandon: false },
    };
    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun }),
      "factoryReset.current": () => openRun,
      "factoryReset.start": () => {
        throw new FakeTrpcError(409, {
          domainCode: "WINDOW_OPEN",
          reasonCode: "WINDOW_OPEN",
          safeMessage: "The 10-minute cancel window is still open.",
          requestId: "req_win_01",
          details: { windowEndsAt: "2026-12-23T20:15:00.000Z" },
        });
      },
    });

    const startBtn = await screen.findByRole("button", { name: "Start reset" });
    await user.click(startBtn);
    await screen.findByText(/The cancel window ends at/i);
  });

  it("follow-up QA: 44px Checkbox targets, Docker backups heading, null external count copy, terminal lastRun guard, and view heading focus", async () => {
    const user = userEvent.setup();
    const dockerPreview: PreviewView = {
      ...previewFixture,
      options: { staff: false, backups: false, configuration: false },
      backupsNotice: "Local backup archives are not managed by this portal on Docker installations.",
      external: [{ label: "External payment processor", count: null }],
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({
        ...readyFixture,
        installationKind: "native" as const,
        lastRun: {
          runId: "run_live_ignored",
          state: "running",
          finishedAt: null,
        },
      }),
      "factoryReset.current": () => null,
      "factoryReset.preview": () => dockerPreview,
    });

    const staffCheckbox = await screen.findByRole("checkbox", { name: "Remove staff accounts" });
    expect(staffCheckbox.className).toContain("min-h-11");
    expect(staffCheckbox.className).toContain("min-w-11");
    expect(screen.queryByText(/Latest factory reset run/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    const previewHeading = await screen.findByRole("heading", { name: "Factory reset preview and confirmation" });
    expect(document.activeElement).toBe(previewHeading);
    expect(screen.getByText("Local backups: not managed on Docker")).toBeInTheDocument();
    expect(screen.getByText("Count not available")).toBeInTheDocument();
    expect(screen.queryByText("Configured")).not.toBeInTheDocument();

    expect(
      describeEvidenceDelivery(
        { ...scheduledRunFixture.evidence, summary: "not_completed" },
        { liveRun: true, runState: "abandoned" },
      ).label,
    ).toBe("Not completed");

    await expectNoAxeViolations(container);
  });
});
