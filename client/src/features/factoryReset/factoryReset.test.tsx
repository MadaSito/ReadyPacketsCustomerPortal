import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { useLayoutEffect, useState, type ReactElement } from "react";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { MaintenanceBanner } from "@/app/shell/common";
import type { AuthApi } from "@/lib/authApi";
import { TRPCProvider } from "@/lib/trpc";
import { NAVIGATION_FOCUS_HEADING_CLASS, PROGRAMMATIC_FOCUS_TARGET_CLASS } from "@/ui";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import MaintenancePage from "@/features/jobs/pages/MaintenancePage";
import { BACKUPS_OUTCOMES } from "@shared/factoryResetOutcomes";
import {
  describeEffectiveBackups,
  describeEvidenceDelivery,
  REASON_FALLBACK_MESSAGES,
  type PreviewView,
  type Readiness,
  type RunView,
} from "./api";
import { PreviewConfirmPanel } from "./components/PreviewConfirmPanel";
import { ReadinessPanel } from "./components/ReadinessPanel";
import { RunActivePanel } from "./components/RunActivePanel";
import { RunReportPanel } from "./components/RunReportPanel";
import FactoryResetPage from "./pages/FactoryResetPage";
import FactoryResetReportPage from "./pages/FactoryResetReportPage";

class FakeTrpcError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly safe: {
      domainCode: string;
      reasonCode: string;
      safeMessage?: string;
      requestId: string;
      details?: Record<string, unknown>;
    },
  ) {
    super(safe.safeMessage ?? safe.domainCode);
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
          const result = await Promise.all(paths.map(async (p, index) => {
            const respond = records[p];
            if (!respond) throw new Error(`Unexpected test request: ${p}`);
            const input = data[index] === undefined ? undefined : superjson.deserialize(data[index]!);
            try {
              return { result: { data: superjson.serialize(await respond(input)) } };
            } catch (err) {
              if (err instanceof FakeTrpcError) {
                status = err.httpStatus;
                return {
                  error: superjson.serialize({
                    message: err.safe.safeMessage ?? err.safe.domainCode,
                    code: -32000,
                    data: { code: "BAD_REQUEST", httpStatus: err.httpStatus, path: p, safe: err.safe },
                  }),
                };
              }
              throw err;
            }
          }));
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
    expect(scheduleButton).toHaveAttribute("aria-disabled", "true");

    // Check required acknowledgements (including evidence_channels_changed).
    await user.click(screen.getByRole("checkbox", { name: /I have exported any issued invoices/i }));
    await user.click(screen.getByRole("checkbox", { name: /I have reviewed recent changes to mail or SIEM destinations/i }));
    expect(scheduleButton).toHaveAttribute("aria-disabled", "true");

    // Type canonical host (case-insensitive).
    await user.type(screen.getByLabelText(/Type the canonical host name/i), "PORTAL.EXAMPLE.TEST");
    expect(scheduleButton).not.toHaveAttribute("aria-disabled");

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

    expect(await screen.findByRole("progressbar", { name: "Factory reset progress" })).toHaveAttribute("aria-valuenow", "3");
    expect(screen.getByText(/Stage 4 of 16 \(3 completed, 19%\)/)).toBeInTheDocument();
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

  it("renders SIEM_SPOOL_INCOMPLETE (L-25aw two-sentence text), generalised AUDIT_SEAL_INCOMPLETE, and sentence counts_json.notices", async () => {
    const serverSiemSpoolIncomplete =
      "The audit log could not be queued for every enabled SIEM destination, so the next stage did not start. Fix the destination or disable it, then continue.";
    const serverMailSettingsReset =
      "This reset also cleared the mail settings, so completion notices cannot be sent until mail is set up again.";
    const failedSpoolRun: RunView = {
      ...scheduledRunFixture,
      state: "failed",
      stage: "objects_sweep",
      stageIndex: 3,
      lastReasonCode: "SIEM_SPOOL_INCOMPLETE",
      plainStatus: serverSiemSpoolIncomplete,
      can: { cancel: false, start: false, continue: true, abandon: true },
      notices: [serverMailSettingsReset],
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun: failedSpoolRun }),
      "factoryReset.current": () => failedSpoolRun,
    });

    expect(await screen.findByText(serverSiemSpoolIncomplete)).toBeInTheDocument();
    expect(screen.getByText(serverMailSettingsReset)).toBeInTheDocument();

    const { REASON_FALLBACK_MESSAGES } = await import("./api");
    expect(REASON_FALLBACK_MESSAGES.SIEM_SPOOL_INCOMPLETE).toBe(serverSiemSpoolIncomplete);
    expect(REASON_FALLBACK_MESSAGES.AUDIT_SEAL_INCOMPLETE).not.toMatch(/confirmation event/i);
    expect(REASON_FALLBACK_MESSAGES.RESET_BUSY).toBe("Another change was being saved at the same moment. Try again.");

    await expectNoAxeViolations(container);
  });

  it("shows the mailSettingsReset warning notice before confirm when configuration reset is selected (N-25av)", async () => {
    const user = userEvent.setup();
    const serverMailSettingsResetPreview =
      "This reset will also clear the mail settings, so completion notices cannot be sent until mail is set up again.";
    const mailResetPreview: PreviewView = {
      ...previewFixture,
      options: { ...previewFixture.options, configuration: true },
      mailSettingsReset: true,
      mailSettingsResetNotice: serverMailSettingsResetPreview,
    };

    const { container } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => mailResetPreview,
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    expect(await screen.findByText(serverMailSettingsResetPreview)).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it("shows preview.backupsNotice as sent by server for native (backups=false/true) and Docker (N-25t, L-25au)", async () => {
    const user = userEvent.setup();
    const keptText =
      "Backup archives on this server are kept and still contain the erased customers and orders. Restoring one, or running a restore drill from one, brings that data back: into a scratch database for a drill, into the live database for a real restore. Off-server backup copies are never touched by a reset; deal with them separately.";
    const deletedText =
      "The backup archives the portal lists on this server, including pre-upgrade backups, are deleted. Copies you made outside the portal and off-server backup copies are never touched by a reset and may still contain the erased customers and orders; deal with them separately.";
    const dockerText =
      "On a Docker installation the portal does not manage local backup archives, so this reset deletes no backup archives. Any backup archives on this server or its volumes, copies you made outside the portal and off-server backup copies are not touched by a reset and may still contain the erased customers and orders; deal with them separately.";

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
    expect(screen.getByText("Backup archives are not deleted by this reset")).toBeInTheDocument();
    expect(screen.queryByText("Backup archives kept on this server")).not.toBeInTheDocument();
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
    expect(screen.getByText("Backup archives listed by this portal will be deleted")).toBeInTheDocument();
    expect(screen.queryByText("Backup archives deleted on this server")).not.toBeInTheDocument();
    await expectNoAxeViolations(deletedRun.container);
    deletedRun.unmount();

    const dockerRun = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, installationKind: "docker" }),
      "factoryReset.current": () => null,
      "factoryReset.preview": () => ({
        ...previewFixture,
        options: { ...previewFixture.options, backups: false },
        backupsNotice: dockerText,
      }),
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    expect(await screen.findByText(dockerText)).toBeInTheDocument();
    expect(screen.getByText("Local backup archives")).toBeInTheDocument();
    await expectNoAxeViolations(dockerRun.container);
  });

  it("shows Delete local backup archives on native installs and hides it on Docker installs (D7.2 / D12)", async () => {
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
    expect(screen.getByText("Options requested")).toBeInTheDocument();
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
      describeEvidenceDelivery({ ...expiredRun.evidence, summary: "not_completed" }).label,
    ).toBe("Not completed");
  });

  it("D9 + D10: surfaces WINDOW_OPEN windowEndsAt timestamp and enforces 44px Try again button on readiness error", async () => {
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

  it("renders terminal run with not_completed evidence as Not completed on both RunActivePanel and RunReportPanel", () => {
    const abandonedNotCompleted: RunView = {
      ...scheduledRunFixture,
      state: "abandoned",
      startedAt: "2026-12-23T20:10:00.000Z",
      finishedAt: "2026-12-23T20:12:00.000Z",
      abandonedBy: "administrator",
      evidence: {
        ...scheduledRunFixture.evidence,
        state: "pending",
        summary: "not_completed",
      },
    };

    const { unmount } = renderUi(
      <RunActivePanel
        run={abandonedNotCompleted}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    expect(screen.getAllByText("Not completed").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Delivery pending")).not.toBeInTheDocument();
    unmount();

    renderUi(<RunReportPanel run={abandonedNotCompleted} />);
    expect(screen.getAllByText("Not completed").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText("Delivery pending")).not.toBeInTheDocument();
  });

  it("L-25ar: renders ReadinessPanel lastRun callout for every server finished state including failed with danger tone", () => {
    const finishedCases = [
      { state: "completed", expectedTitle: "Latest factory reset run: completed", expectedClass: "bg-info-soft" },
      { state: "cancelled", expectedTitle: "Latest factory reset run: cancelled", expectedClass: "bg-info-soft" },
      { state: "expired", expectedTitle: "Latest factory reset run: expired", expectedClass: "bg-warning-soft" },
      { state: "abandoned", expectedTitle: "Latest factory reset run: abandoned", expectedClass: "bg-warning-soft" },
      { state: "failed", expectedTitle: "Latest factory reset run: failed", expectedClass: "bg-danger-soft" },
    ] as const;

    for (const c of finishedCases) {
      const { container, unmount } = renderUi(
        <ReadinessPanel
          readiness={{
            ...readyFixture,
            lastRun: {
              runId: `run_${c.state}`,
              state: c.state,
              finishedAt: "2026-12-23T20:30:00.000Z",
            },
          }}
          options={{ staff: false, backups: false, configuration: false }}
          onOptionsChange={vi.fn()}
          onPreview={vi.fn()}
          previewPending={false}
          onRefresh={vi.fn()}
          refreshing={false}
        />,
      );
      expect(screen.getByText(c.expectedTitle)).toBeInTheDocument();
      const calloutBox = screen.getByText(c.expectedTitle).closest("div.rounded-\\[var\\(--radius-card\\)\\]");
      expect(calloutBox?.className).toContain(c.expectedClass);
      expect(container.textContent).toContain(`run_${c.state}`);
      expect(screen.getByRole("link", { name: "View report" })).toHaveAttribute(
        "href",
        `/admin/factory-reset/report/run_${c.state}`,
      );
      unmount();
    }
  });

  it("N-25ba: renders Options requested vs Backups rows distinctly for every BACKUPS_OUTCOMES value", () => {
    const expectedByOutcome: Record<(typeof BACKUPS_OUTCOMES)[number], string> = {
      kept: "Backups were not deleted (deletion was requested)",
      to_delete: "Local backups scheduled for deletion",
      deleted: "Local backups deleted",
      partly_deleted: "Some backup archives were deleted before the run stopped (2 archives removed)",
      skipped_docker: "Backups were not deleted; skipped on Docker installation (deletion was requested)",
    };

    for (const outcome of BACKUPS_OUTCOMES) {
      const run: RunView = {
        ...scheduledRunFixture,
        state: outcome === "partly_deleted" ? "abandoned" : "completed",
        options: { staff: false, backups: true, configuration: false },
        effectiveOptions: { staff: false, backups: outcome, configuration: false },
        removed: outcome === "partly_deleted" ? [{ category: "backups", label: "Local backups", count: 2 }] : [],
      };
      const { unmount } = renderUi(<RunReportPanel run={run} />);
      expect(screen.getByText("Options requested")).toBeInTheDocument();
      expect(screen.getByText("Delete local backups")).toBeInTheDocument();
      expect(screen.getByText("Backups")).toBeInTheDocument();
      expect(screen.getByText(expectedByOutcome[outcome])).toBeInTheDocument();
      unmount();
    }
  });

  it("follows preview.mailSettingsReset true/false without rewriting server notices, and labels null external counts as Not counted by this portal", () => {
    const serverDockerNotice =
      "On a Docker installation the portal does not manage local backup archives, so this reset deletes no backup archives. Any backup archives on this server or its volumes, copies you made outside the portal and off-server backup copies are not touched by a reset and may still contain the erased customers and orders; deal with them separately.";
    const serverMailPreviewNotice =
      "This reset will also clear the mail settings, so completion notices cannot be sent until mail is set up again.";
    const configWithMailFalse: PreviewView = {
      ...previewFixture,
      options: { staff: false, backups: false, configuration: true },
      resetByConfiguration: [],
      mailSettingsReset: false,
      mailSettingsResetNotice: null,
      backupsNotice: serverDockerNotice,
      external: [{ label: "Payments, invoices and receipts held by your payment provider are not changed.", count: null }],
    };

    const { unmount } = renderUi(
      <PreviewConfirmPanel
        preview={configWithMailFalse}
        installationKind="docker"
        confirmPending={false}
        confirmError={null}
        previewStale={false}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(screen.queryByText("Mail settings will be cleared")).not.toBeInTheDocument();
    expect(screen.queryByText(/Mail settings will be cleared and must be set up again/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Storefront, branding, catalog, and workflow settings will return to shipped defaults/i)).toBeInTheDocument();
    expect(screen.getByText("Local backup archives")).toBeInTheDocument();
    expect(screen.getByText(serverDockerNotice)).toBeInTheDocument();
    expect(screen.getByText("Not counted by this portal")).toBeInTheDocument();
    expect(screen.queryByText("Configured")).not.toBeInTheDocument();
    unmount();

    const configWithMailTrue: PreviewView = {
      ...configWithMailFalse,
      mailSettingsReset: true,
      mailSettingsResetNotice: serverMailPreviewNotice,
    };
    renderUi(
      <PreviewConfirmPanel
        preview={configWithMailTrue}
        confirmPending={false}
        confirmError={null}
        previewStale={false}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(screen.getByText("Mail settings will be cleared")).toBeInTheDocument();
    expect(screen.getByText(serverMailPreviewNotice)).toBeInTheDocument();
    expect(screen.queryByText(/This reset also cleared/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Mail settings will be cleared and must be set up again after the reset/i)).toBeInTheDocument();
  });

  it("N-25ax: keeps stage text, aria-valuenow, bar fill, and percentage consistent with 0-based server stageIndex (and 100% on completed)", () => {
    const ordersRun: RunView = {
      ...scheduledRunFixture,
      state: "running",
      startedAt: "2026-12-23T20:10:00.000Z",
      stage: "orders",
      stageIndex: 2,
      stageCount: 12,
      can: { cancel: false, start: false, continue: true, abandon: true },
    };

    const { unmount } = renderUi(
      <RunActivePanel
        run={ordersRun}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    expect(screen.getByText("Stage 3 of 12 (2 completed, 17%)")).toBeInTheDocument();
    const progressbar = screen.getByRole("progressbar", { name: "Factory reset progress" });
    expect(progressbar).toHaveAttribute("aria-valuenow", "2");
    expect(progressbar).toHaveAttribute("aria-valuemax", "12");
    expect(progressbar).toHaveAttribute("aria-valuetext", "2 of 12 stages completed (17%)");
    expect(progressbar.firstElementChild).toHaveStyle({ width: "17%" });
    unmount();

    const completedAtLastStage: RunView = {
      ...ordersRun,
      state: "completed",
      stage: "report",
      stageIndex: 11,
      stageCount: 12,
      finishedAt: "2026-12-23T20:15:00.000Z",
    };
    const completedRender = renderUi(
      <RunActivePanel
        run={completedAtLastStage}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    expect(screen.getByText("12 of 12 stages completed (100%)")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Factory reset progress" })).toHaveAttribute("aria-valuenow", "12");
    completedRender.unmount();

    const abandonedAtOrders: RunView = {
      ...ordersRun,
      state: "abandoned",
      finishedAt: "2026-12-23T20:15:00.000Z",
      abandonedBy: "administrator",
      external: [{ label: "Events already sent to your SIEM or syslog server stay there.", count: null }],
    };
    renderUi(<RunReportPanel run={abandonedAtOrders} />);
    expect(screen.getByText(/Stopped at stage 3 of 12 \(2 of 12 completed\)/i)).toBeInTheDocument();
    expect(screen.getByText("Not counted by this portal")).toBeInTheDocument();
  });

  it("contains no off-box jargon and no em dashes across all rendered factory reset panels", () => {
    const panels = [
      <ReadinessPanel
        key="readiness"
        readiness={{
          ...readyFixture,
          lastRun: { runId: "run_prev", state: "expired", finishedAt: "2026-12-23T20:00:00.000Z" },
        }}
        options={{ staff: true, backups: true, configuration: true }}
        onOptionsChange={vi.fn()}
        onPreview={vi.fn()}
        previewPending={false}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
      <PreviewConfirmPanel
        key="preview"
        preview={{
          ...previewFixture,
          options: { staff: true, backups: true, configuration: true },
          mailSettingsReset: true,
          external: [{ label: "Payments held by provider", count: null }],
        }}
        confirmPending={false}
        confirmError={null}
        previewStale={false}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
      <RunActivePanel
        key="active"
        run={{
          ...scheduledRunFixture,
          state: "paused",
          startedAt: "2026-12-23T20:10:00.000Z",
          stage: "orders",
          stageIndex: 2,
          can: { cancel: false, start: false, continue: true, abandon: true },
        }}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
      <RunReportPanel
        key="report"
        run={{
          ...scheduledRunFixture,
          state: "abandoned",
          startedAt: "2026-12-23T20:10:00.000Z",
          finishedAt: "2026-12-23T20:12:00.000Z",
          stage: "orders",
          stageIndex: 2,
          abandonedBy: "administrator",
          external: [{ label: "Events already sent to your SIEM or syslog server stay there.", count: null }],
        }}
      />,
    ];

    for (const panel of panels) {
      const { container, unmount } = renderUi(panel);
      const rendered = container.textContent ?? "";
      expect(rendered.toLowerCase()).not.toContain("off-box");
      expect(rendered).not.toContain("\u2014");
      unmount();
    }
  });

  it("D4 focus (L-25as/L-25at): moves focus only on user-started transitions; never on first load, direct report, or Refresh preview; returns focus on step-up Escape", async () => {
    const user = userEvent.setup();
    let stepUpAttempts = 0;
    let previewCount = 0;
    let activeOpenRun: RunView | null = null;

    // 1. Initial load on Readiness does not steal focus.
    const { container, unmount } = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, openRun: activeOpenRun }),
      "factoryReset.current": () => activeOpenRun,
      "factoryReset.preview": () => {
        previewCount += 1;
        return { ...previewFixture, previewToken: `prev_tok_${previewCount}` };
      },
      "factoryReset.confirm": () => {
        stepUpAttempts += 1;
        if (stepUpAttempts === 1) {
          throw new FakeTrpcError(403, {
            domainCode: "STEP_UP_REQUIRED",
            reasonCode: "STEP_UP_REQUIRED",
            safeMessage: "Fresh verification required.",
            requestId: "req_su_01",
          });
        }
        activeOpenRun = scheduledRunFixture;
        return scheduledRunFixture;
      },
      "factoryReset.cancel": () => {
        activeOpenRun = null;
        return {
          ...scheduledRunFixture,
          state: "cancelled",
          finishedAt: "2026-12-23T20:06:00.000Z",
          can: { cancel: false, start: false, continue: false, abandon: false },
        };
      },
    });

    await screen.findByText("Readiness checks");
    expect(document.activeElement).toBe(document.body);

    // 2. Preview renders -> focus moves to visible Callout h2 heading with NAVIGATION_FOCUS_HEADING_CLASS.
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));
    let previewTitle!: HTMLElement;
    await waitFor(() => {
      previewTitle = screen.getByRole("heading", {
        level: 2,
        name: "Destructive action: review every count before scheduling",
      });
      expect(document.activeElement).toBe(previewTitle);
    });
    expect(previewTitle.className).toContain(NAVIGATION_FOCUS_HEADING_CLASS);

    // 2b. Refresh preview (remounts PreviewConfirmPanel with new previewToken) MUST NOT hijack focus back to title.
    const refreshPreviewBtn = screen.getByRole("button", { name: "Refresh preview" });
    await user.click(refreshPreviewBtn);
    await waitFor(() => expect(previewCount).toBe(2));
    const refreshedPreviewTitle = screen.getByRole("heading", {
      level: 2,
      name: "Destructive action: review every count before scheduling",
    });
    expect(document.activeElement).not.toBe(refreshedPreviewTitle);

    // 3. Step-up Escape on Schedule returns focus to Schedule factory reset button (even though disabled while pending).
    for (const cb of screen.getAllByRole("checkbox")) {
      await user.click(cb);
    }
    await user.type(screen.getByLabelText(/Type the canonical host name/i), previewFixture.confirmationHost);
    const scheduleBtn = screen.getByRole("button", { name: "Schedule factory reset" });
    await user.click(scheduleBtn);
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(scheduleBtn);
    });

    // 4. Confirm succeeds -> Active panel visible Callout h2 takes focus; Cancel -> Report Callout h2 takes focus.
    await user.click(scheduleBtn);
    let activeTitle!: HTMLElement;
    await waitFor(() => {
      activeTitle = screen.getByRole("heading", { level: 2, name: /Factory reset scheduled/i });
      expect(document.activeElement).toBe(activeTitle);
    });
    expect(activeTitle.className).toContain(NAVIGATION_FOCUS_HEADING_CLASS);

    await user.click(screen.getByRole("button", { name: "Cancel reset" }));
    let cancelledTitle!: HTMLElement;
    await waitFor(() => {
      cancelledTitle = screen.getByRole("heading", { level: 2, name: "Factory reset cancelled" });
      expect(document.activeElement).toBe(cancelledTitle);
    });
    expect(cancelledTitle.className).toContain(NAVIGATION_FOCUS_HEADING_CLASS);

    await expectNoAxeViolations(container);
    unmount();

    // 5. Direct /admin/factory-reset/report/:runId load MUST NOT hijack focus.
    const directReport = renderConsole(
      <Route path="/admin/factory-reset/report/:runId" component={FactoryResetReportPage} />,
      {
        "factoryReset.report": () => ({
          ...scheduledRunFixture,
          state: "completed",
          startedAt: "2026-12-23T20:10:00.000Z",
          finishedAt: "2026-12-23T20:12:00.000Z",
        }),
      },
      "/admin/factory-reset/report/run_direct_01",
    );
    await screen.findByText("Factory reset completed");
    expect(document.activeElement).toBe(document.body);
    directReport.unmount();

    // 6. Start completes -> Report visible Callout title takes focus; initial load with active run does NOT steal focus.
    const readyToStart: RunView = {
      ...scheduledRunFixture,
      can: { cancel: false, start: true, continue: false, abandon: false },
    };
    const completedRun: RunView = {
      ...scheduledRunFixture,
      state: "completed",
      startedAt: "2026-12-23T20:10:00.000Z",
      finishedAt: "2026-12-23T20:12:00.000Z",
      can: { cancel: false, start: false, continue: false, abandon: false },
    };
    let currentRun: RunView | null = readyToStart;
    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({ ...readyFixture, canPreview: false, openRun: currentRun }),
      "factoryReset.current": () => currentRun,
      "factoryReset.start": () => {
        currentRun = null;
        return completedRun;
      },
    });

    await screen.findByRole("button", { name: "Start reset" });
    expect(document.activeElement).toBe(document.body);

    await user.click(screen.getByRole("button", { name: "Start reset" }));
    let completedTitle!: HTMLElement;
    await waitFor(() => {
      completedTitle = screen.getByRole("heading", { level: 2, name: "Factory reset completed" });
      expect(document.activeElement).toBe(completedTitle);
    });
    expect(completedTitle.className).toContain(NAVIGATION_FOCUS_HEADING_CLASS);
  });

  it("N-25bm error wrappers use PROGRAMMATIC_FOCUS_TARGET_CLASS on PreviewConfirmPanel and RunActivePanel", () => {
    const previewErr = renderUi(
      <PreviewConfirmPanel
        preview={previewFixture}
        confirmPending={false}
        confirmError="Could not schedule"
        previewStale={false}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const previewWrapper = screen
      .getByText("Could not schedule factory reset")
      .closest('[role="alert"]')?.parentElement;
    expect(previewWrapper).toHaveAttribute("tabindex", "-1");
    expect(previewWrapper?.className).toContain(PROGRAMMATIC_FOCUS_TARGET_CLASS);
    expect(document.activeElement).toBe(previewWrapper);
    previewErr.unmount();

    const activeErr = renderUi(
      <RunActivePanel
        run={scheduledRunFixture}
        actionPending={null}
        actionError="Window still open"
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    const activeWrapper = screen
      .getByText("Action could not be completed")
      .closest('[role="alert"]')?.parentElement;
    expect(activeWrapper).toHaveAttribute("tabindex", "-1");
    expect(activeWrapper?.className).toContain(PROGRAMMATIC_FOCUS_TARGET_CLASS);
    expect(document.activeElement).toBe(activeWrapper);
    activeErr.unmount();
  });

  it("L-25bj: when an active run ends without this tab acting, fetches report, focuses report h2, invalidates readiness, and stops polling", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const runningRun: RunView = {
        ...scheduledRunFixture,
        runId: "run_poll_01",
        state: "running",
        startedAt: "2026-12-23T20:10:00.000Z",
        stage: "orders",
        stageIndex: 2,
        can: { cancel: false, start: false, continue: false, abandon: false },
      };
      const completedReport: RunView = {
        ...runningRun,
        state: "completed",
        stage: "report",
        stageIndex: 11,
        finishedAt: "2026-12-23T20:12:00.000Z",
        plainStatus: "The factory reset completed.",
      };
      let currentRun: RunView | null = runningRun;
      let lastRun: Readiness["lastRun"] = null;
      let currentCalls = 0;
      let readinessCalls = 0;

      const first = renderConsole(<FactoryResetPage />, {
        "factoryReset.readiness": () => {
          readinessCalls += 1;
          return {
            ...readyFixture,
            canPreview: currentRun === null,
            openRun: currentRun,
            lastRun,
          };
        },
        "factoryReset.current": () => {
          currentCalls += 1;
          return currentRun;
        },
        "factoryReset.report": () => completedReport,
      });

      const refreshBtn = await screen.findByRole("button", { name: "Refresh" });
      refreshBtn.focus();
      expect(document.activeElement).toBe(refreshBtn);
      const readinessBefore = readinessCalls;

      // Run completes on the server; next poll sees current() === null.
      currentRun = null;
      lastRun = {
        runId: "run_poll_01",
        state: "completed",
        finishedAt: "2026-12-23T20:12:00.000Z",
      };

      await vi.advanceTimersByTimeAsync(5_500);
      const reportHeading = await screen.findByRole("heading", { level: 2, name: "Factory reset completed" });
      await waitFor(() => {
        expect(document.activeElement).toBe(reportHeading);
      });
      expect(readinessCalls).toBeGreaterThan(readinessBefore);

      // Polling must stop once current() returns null.
      const callsAfterStop = currentCalls;
      await vi.advanceTimersByTimeAsync(16_000);
      expect(currentCalls).toBe(callsAfterStop);
      first.unmount();

      // Fallback when report(runId) fails: refetched readiness shows Latest factory reset run h2 and focuses it, polling stops.
      currentRun = { ...runningRun, runId: "run_poll_fallback", state: "scheduled" };
      lastRun = null;
      currentCalls = 0;
      const fallback = renderConsole(<FactoryResetPage />, {
        "factoryReset.readiness": () => ({
          ...readyFixture,
          canPreview: currentRun === null,
          openRun: currentRun,
          lastRun,
        }),
        "factoryReset.current": () => {
          currentCalls += 1;
          return currentRun;
        },
        "factoryReset.report": () => {
          throw new Error("Report temporarily unavailable");
        },
      });

      const fallbackRefresh = await screen.findByRole("button", { name: "Refresh" });
      fallbackRefresh.focus();
      currentRun = null;
      lastRun = {
        runId: "run_poll_fallback",
        state: "expired",
        finishedAt: "2026-12-23T20:15:00.000Z",
      };

      await vi.advanceTimersByTimeAsync(5_500);
      const latestHeading = await screen.findByRole("heading", {
        level: 2,
        name: "Latest factory reset run: expired",
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(latestHeading);
      });
      const fallbackCallsAfterStop = currentCalls;
      await vi.advanceTimersByTimeAsync(16_000);
      expect(currentCalls).toBe(fallbackCallsAfterStop);
      fallback.unmount();

      // Outside focus must not be stolen when active run ends on poll.
      currentRun = { ...runningRun, runId: "run_poll_outside", state: "scheduled" };
      lastRun = null;
      const outside = renderConsole(
        <>
          <button type="button">Outside navigation</button>
          <FactoryResetPage />
        </>,
        {
          "factoryReset.readiness": () => ({
            ...readyFixture,
            canPreview: currentRun === null,
            openRun: currentRun,
            lastRun,
          }),
          "factoryReset.current": () => currentRun,
          "factoryReset.report": () => ({ ...completedReport, runId: "run_poll_outside", state: "cancelled" }),
        },
      );

      await screen.findByRole("button", { name: "Refresh" });
      const outsideBtn = screen.getByRole("button", { name: "Outside navigation" });
      outsideBtn.focus();
      currentRun = null;
      lastRun = {
        runId: "run_poll_outside",
        state: "cancelled",
        finishedAt: "2026-12-23T20:16:00.000Z",
      };

      await vi.advanceTimersByTimeAsync(5_500);
      await screen.findByRole("heading", { level: 2, name: "Factory reset cancelled" });
      expect(document.activeElement).toBe(outsideBtn);
      outside.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("L-25bh: BACKUPS_NOT_AVAILABLE fallback matches server portal-behaviour wording and never claims no local archives or keeps no backups", async () => {
    const user = userEvent.setup();
    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => {
        throw new FakeTrpcError(409, {
          domainCode: "BACKUPS_NOT_AVAILABLE",
          reasonCode: "BACKUPS_NOT_AVAILABLE",
          requestId: "req_docker_backups",
        });
      },
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    const expected =
      "On a Docker installation the portal does not manage local backup archives, so it cannot delete them. Any backup archives on this server or its volumes are not touched by a reset; deal with them separately.";
    const refusal = await screen.findByText(expected);
    expect(refusal).toBeInTheDocument();
    const alertText = refusal.closest('[role="alert"]')?.textContent ?? refusal.textContent ?? "";
    expect(alertText.toLowerCase()).not.toContain("no local archives");
    expect(alertText.toLowerCase()).not.toContain("keeps no backups");
  });

  it("Q25-2(a): Refresh preview keeps the button mounted and never drops focus to BODY", async () => {
    const user = userEvent.setup();
    let previewCall = 0;
    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => readyFixture,
      "factoryReset.current": () => null,
      "factoryReset.preview": () => {
        previewCall += 1;
        return {
          ...previewFixture,
          previewToken: `preview_token_${previewCall}`,
        };
      },
    });

    await screen.findByRole("button", { name: "Preview factory reset" });
    await user.click(screen.getByRole("button", { name: "Preview factory reset" }));

    const refreshBtn = await screen.findByRole("button", { name: "Refresh preview" });
    refreshBtn.focus();
    expect(document.activeElement).toBe(refreshBtn);

    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(previewCall).toBe(2);
    });
    expect(document.activeElement).toBe(refreshBtn);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("Q25-2(b): Continue reset uses aria-disabled while in flight (never drops focus to BODY) and focuses the h2 or error wrapper on result", async () => {
    const user = userEvent.setup();
    const failedRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_q25_2b",
      state: "failed",
      startedAt: "2026-12-23T20:10:00.000Z",
      stage: "orders",
      stageIndex: 2,
      plainStatus: "Audit seal failed; retry when ready.",
      can: { cancel: false, start: false, continue: true, abandon: true },
    };
    const deferred: {
      resolve?: (run: RunView) => void;
      reject?: (err: Error) => void;
    } = {};
    let continueAttempt = 0;

    renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({
        ...readyFixture,
        canPreview: false,
        openRun: failedRun,
      }),
      "factoryReset.current": () => failedRun,
      "factoryReset.continue": () =>
        new Promise<RunView>((resolve, reject) => {
          continueAttempt += 1;
          deferred.resolve = resolve;
          deferred.reject = reject;
        }),
    });

    const continueBtn = await screen.findByRole("button", { name: "Continue reset" });
    continueBtn.focus();
    expect(document.activeElement).toBe(continueBtn);

    // Trigger Continue by keyboard; button stays enabled in DOM (aria-disabled) so focus stays on it while in flight.
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(continueAttempt).toBe(1);
    });
    expect(continueBtn).not.toBeDisabled();
    expect(continueBtn).toHaveAttribute("aria-disabled", "true");
    expect(document.activeElement).toBe(continueBtn);
    expect(document.activeElement).not.toBe(document.body);

    // Resolve with the run still failed -> focus moves to the active panel h2 (never BODY).
    deferred.resolve?.({ ...failedRun, plainStatus: "Still failed after retry." });
    await waitFor(() => {
      const h2 = screen.getByRole("heading", { level: 2, name: "Factory reset failed" });
      expect(document.activeElement).toBe(h2);
    });
    expect(document.activeElement).not.toBe(document.body);

    // Trigger Continue again and fail with an error -> focus moves to the error wrapper (never BODY).
    continueBtn.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(continueAttempt).toBe(2);
    });
    expect(document.activeElement).toBe(continueBtn);

    deferred.reject?.(
      new FakeTrpcError(503, {
        domainCode: "SIEM_SPOOL_INCOMPLETE",
        reasonCode: "SIEM_SPOOL_INCOMPLETE",
        requestId: "req_q25_2b_err",
      }),
    );
    await waitFor(() => {
      const errHeading = screen.getByText("Action could not be completed");
      const errWrapper = errHeading.closest('[role="alert"]')?.parentElement;
      expect(errWrapper).toBeTruthy();
      expect(document.activeElement).toBe(errWrapper);
      expect(document.activeElement).not.toBe(document.body);
    });
  });

  it("Q25-4: polls failed and paused runs, shows the abandoned report when another admin abandons, stops polling, and respects side-nav focus", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      for (const startState of ["failed", "paused"] as const) {
        const activeRun: RunView = {
          ...scheduledRunFixture,
          runId: `run_q25_4_${startState}`,
          state: startState,
          startedAt: "2026-12-23T20:10:00.000Z",
          stage: "orders",
          stageIndex: 3,
          plainStatus: startState === "failed" ? "Failed at orders stage." : "Paused at orders stage.",
          can: { cancel: false, start: false, continue: true, abandon: true },
        };
        const abandonedReport: RunView = {
          ...activeRun,
          state: "abandoned",
          finishedAt: "2026-12-23T20:20:00.000Z",
          abandonedBy: "administrator",
          plainStatus: "Abandoned by another administrator.",
          can: { cancel: false, start: false, continue: false, abandon: false },
        };
        let currentRun: RunView | null = activeRun;
        let lastRun: Readiness["lastRun"] = {
          runId: "run_older_stale",
          state: "completed",
          finishedAt: "2026-12-20T10:00:00.000Z",
        };
        let currentCalls = 0;

        const rendered = renderConsole(<FactoryResetPage />, {
          "factoryReset.readiness": () => ({
            ...readyFixture,
            canPreview: currentRun === null,
            openRun: currentRun,
            lastRun,
          }),
          "factoryReset.current": () => {
            currentCalls += 1;
            return currentRun;
          },
          "factoryReset.report": () => abandonedReport,
        });

        const refreshBtn = await screen.findByRole("button", { name: "Refresh" });
        refreshBtn.focus();
        expect(document.activeElement).toBe(refreshBtn);

        // Another administrator abandons the run.
        currentRun = null;
        lastRun = {
          runId: abandonedReport.runId,
          state: "abandoned",
          finishedAt: abandonedReport.finishedAt!,
        };

        await vi.advanceTimersByTimeAsync(5_500);

        await waitFor(() => {
          const abandonedTitle = screen.getByRole("heading", { level: 2, name: "Factory reset abandoned" });
          expect(screen.getByText(`Run ${abandonedReport.runId}`)).toBeInTheDocument();
          expect(document.activeElement).toBe(abandonedTitle);
          expect(document.activeElement).not.toBe(document.body);
        });

        // Polling stops once terminal.
        const callsAfter = currentCalls;
        await vi.advanceTimersByTimeAsync(15_000);
        expect(currentCalls).toBe(callsAfter);
        rendered.unmount();
      }

      // When focus is inside the side navigation, abandoning externally updates to the report without stealing focus.
      const pausedRun: RunView = {
        ...scheduledRunFixture,
        runId: "run_q25_4_nav",
        state: "paused",
        startedAt: "2026-12-23T20:10:00.000Z",
        stage: "orders",
        stageIndex: 3,
        can: { cancel: false, start: false, continue: true, abandon: true },
      };
      const abandonedNav: RunView = {
        ...pausedRun,
        state: "abandoned",
        finishedAt: "2026-12-23T20:21:00.000Z",
        abandonedBy: "administrator",
        can: { cancel: false, start: false, continue: false, abandon: false },
      };
      let navCurrent: RunView | null = pausedRun;
      const withNav = renderConsole(
        <div>
          <nav aria-label="Side navigation">
            <a href="/admin/audit">Audit log</a>
          </nav>
          <FactoryResetPage />
        </div>,
        {
          "factoryReset.readiness": () => ({
            ...readyFixture,
            canPreview: navCurrent === null,
            openRun: navCurrent,
          }),
          "factoryReset.current": () => navCurrent,
          "factoryReset.report": () => abandonedNav,
        },
      );

      await screen.findByRole("button", { name: "Refresh" });
      const navLink = screen.getByRole("link", { name: "Audit log" });
      navLink.focus();
      expect(document.activeElement).toBe(navLink);

      navCurrent = null;
      await vi.advanceTimersByTimeAsync(5_500);
      await screen.findByRole("heading", { level: 2, name: "Factory reset abandoned" });
      expect(document.activeElement).toBe(navLink);
      withNav.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Q25-5: failed-before-start report (startedAt === null) explains reset did not start instead of claiming no SIEM destinations configured", () => {
    const failedBeforeStart: RunView = {
      ...scheduledRunFixture,
      runId: "run_q25_5",
      state: "failed",
      startedAt: null,
      finishedAt: "2026-12-23T20:06:00.000Z",
      evidence: {
        state: "failed",
        summary: "failed",
        mail: { recipients: 1, sent: 0, failed: 1, otherThanActor: 0 },
        siem: [{ destinationName: "Primary SIEM", status: "failed" }],
      },
      spool: [],
      plainStatus: "Evidence delivery failed before the reset started.",
    };

    renderUi(<RunReportPanel run={failedBeforeStart} />);

    expect(
      screen.getByText("Reset did not start, so no audit entries were queued for SIEM."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No SIEM spool destinations configured.")).not.toBeInTheDocument();
  });

  it("Q25-5 (LD-25-17): distinguishes incomplete started runs, completed runs with SIEM destinations and empty spool, and completed runs with zero SIEM destinations", () => {
    const startedStoppedAtSeal: RunView = {
      ...scheduledRunFixture,
      runId: "run_q25_5_seal_abandoned",
      state: "abandoned",
      stage: "orders",
      stageIndex: 2,
      startedAt: "2026-12-23T20:10:00.000Z",
      finishedAt: "2026-12-23T20:11:00.000Z",
      lastReasonCode: "AUDIT_SEAL_INCOMPLETE",
      abandonedBy: "administrator",
      evidence: {
        state: "none_acknowledged",
        summary: "delivered_not_counted",
        notCounted: { mail: 2, siem: 1 },
        mail: { recipients: 3, sent: 3, failed: 0, otherThanActor: 2 },
        siem: [{ destinationName: "QA SIEM receiver", status: "delivered" }],
      },
      spool: [],
      plainStatus: "Reset stopped at the audit seal before deleting any data.",
    };

    const { rerender } = renderUi(<RunReportPanel run={startedStoppedAtSeal} />);
    expect(
      screen.getByText("No audit entries were queued for SIEM because this reset did not complete."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No SIEM spool destinations configured.")).not.toBeInTheDocument();

    rerender(
      <RunReportPanel
        run={{
          ...startedStoppedAtSeal,
          runId: "run_q25_5_seal_failed",
          state: "failed",
          abandonedBy: null,
        }}
      />,
    );
    expect(
      screen.getByText("No audit entries were queued for SIEM because this reset did not complete."),
    ).toBeInTheDocument();
    expect(screen.queryByText("No SIEM spool destinations configured.")).not.toBeInTheDocument();

    const completedRunBase: RunView = {
      ...scheduledRunFixture,
      state: "completed",
      stage: "report",
      stageIndex: 15,
      startedAt: "2026-12-23T20:10:00.000Z",
      finishedAt: "2026-12-23T20:12:00.000Z",
      plainStatus: "Factory reset completed.",
    };

    rerender(
      <RunReportPanel
        run={{
          ...completedRunBase,
          runId: "run_q25_5_completed_with_siem",
          evidence: {
            ...completedRunBase.evidence,
            siem: [{ destinationName: "QA SIEM receiver", status: "delivered" }],
          },
          spool: [],
        }}
      />,
    );
    expect(screen.getByText("No audit entries were queued for SIEM in this run.")).toBeInTheDocument();
    expect(screen.queryByText("No SIEM spool destinations configured.")).not.toBeInTheDocument();

    rerender(
      <RunReportPanel
        run={{
          ...completedRunBase,
          runId: "run_q25_5_completed_no_siem",
          evidence: {
            ...completedRunBase.evidence,
            siem: [],
          },
          spool: [],
        }}
      />,
    );
    expect(screen.getByText("No SIEM spool destinations configured.")).toBeInTheDocument();
  });

  it("Q25-7: first press of Return to readiness checks after this tab's own Abandon or completed Start shows readiness and focuses its h2", async () => {
    const user = userEvent.setup();
    const pausedRun: RunView = {
      ...scheduledRunFixture,
      runId: "run_q25_7_abandon",
      state: "paused",
      startedAt: "2026-12-23T20:10:00.000Z",
      stage: "orders",
      stageIndex: 3,
      can: { cancel: false, start: false, continue: true, abandon: true },
    };
    const abandonedRun: RunView = {
      ...pausedRun,
      state: "abandoned",
      finishedAt: "2026-12-23T20:15:00.000Z",
      abandonedBy: "administrator",
      can: { cancel: false, start: false, continue: false, abandon: false },
    };

    let currentRun: RunView | null = pausedRun;
    let lastRun: Readiness["lastRun"] = null;
    const first = renderConsole(<FactoryResetPage />, {
      "factoryReset.readiness": () => ({
        ...readyFixture,
        canPreview: currentRun === null,
        openRun: currentRun,
        lastRun,
      }),
      "factoryReset.current": () => currentRun,
      "factoryReset.report": () => abandonedRun,
      "factoryReset.abandon": () => {
        currentRun = null;
        lastRun = {
          runId: abandonedRun.runId,
          state: "abandoned",
          finishedAt: abandonedRun.finishedAt!,
        };
        return abandonedRun;
      },
    });

    await user.click(await screen.findByRole("button", { name: "Abandon reset" }));
    await user.type(
      screen.getByLabelText("Type this installation's canonical host name to abandon"),
      "portal.example.test",
    );
    await user.click(screen.getByRole("button", { name: "Confirm abandon" }));

    await screen.findByRole("heading", { level: 2, name: "Factory reset abandoned" });

    // Single click on Return to readiness checks must stay on readiness (not bounce back to report) and focus h2.
    await user.click(screen.getByRole("button", { name: "Return to readiness checks" }));
    await screen.findByRole("button", { name: "Preview factory reset" });
    expect(screen.queryByRole("heading", { level: 2, name: "Factory reset abandoned" })).not.toBeInTheDocument();
    await waitFor(() => {
      const readinessH2 = screen.getByRole("heading", {
        level: 2,
        name: "Latest factory reset run: abandoned",
      });
      expect(document.activeElement).toBe(readinessH2);
    });
    first.unmount();
  });

  it("Q25-9: readiness precondition list and items use min-w-0 and wrapping so 320 px layouts do not overflow", () => {
    const longCodeReadiness: Readiness = {
      ...readyFixture,
      checks: [
        {
          code: "SIEM_SPOOL_INCOMPLETE",
          ok: false,
          plainReason: "A SIEM spool destination is currently incomplete and blocking readiness.",
        },
      ],
    };

    renderUi(
      <ReadinessPanel
        readiness={longCodeReadiness}
        options={{ staff: false, backups: false, configuration: false }}
        onOptionsChange={vi.fn()}
        onPreview={vi.fn()}
        previewPending={false}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );

    const list = screen.getByRole("list", { name: "Factory reset readiness checks" });
    expect(list.className).toContain("min-w-0");
    const item = list.querySelector("li");
    expect(item?.className).toContain("min-w-0");
    const codeEl = screen.getByText("SIEM_SPOOL_INCOMPLETE");
    expect(codeEl.className).toContain("[overflow-wrap:anywhere]");
  });

  it("Q25-11b: abandon form advises restoring from backup only when backups still exist, and plainly states when backups were deleted or partly deleted", async () => {
    const user = userEvent.setup();
    const basePaused: RunView = {
      ...scheduledRunFixture,
      runId: "run_q25_11b",
      state: "paused",
      startedAt: "2026-12-23T20:10:00.000Z",
      stage: "configuration",
      stageIndex: 10,
      can: { cancel: false, start: false, continue: true, abandon: true },
    };

    // 1. Backups still exist (kept)
    const keptRender = renderUi(
      <RunActivePanel
        run={{
          ...basePaused,
          effectiveOptions: { staff: false, configuration: false, backups: "kept" },
        }}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Abandon reset" }));
    expect(screen.getByText(/inspect or restore from backup\./)).toBeInTheDocument();
    keptRender.unmount();

    // 2. Backups already deleted by this run
    const deletedRender = renderUi(
      <RunActivePanel
        run={{
          ...basePaused,
          options: { staff: false, configuration: false, backups: true },
          effectiveOptions: { staff: false, configuration: false, backups: "deleted" },
        }}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Abandon reset" }));
    expect(screen.getByText(/Local backups on this server were already deleted by this run/)).toBeInTheDocument();
    expect(screen.queryByText(/inspect or restore from backup\./)).not.toBeInTheDocument();
    deletedRender.unmount();

    // 3. Backups partly deleted before run stopped
    const partialRender = renderUi(
      <RunActivePanel
        run={{
          ...basePaused,
          stage: "backups",
          stageIndex: 9,
          options: { staff: false, configuration: false, backups: true },
          effectiveOptions: { staff: false, configuration: false, backups: "partly_deleted" },
          removed: [{ category: "backups", label: "Local backups", count: 2 }],
        }}
        actionPending={null}
        actionError={null}
        onCancel={vi.fn()}
        onStart={vi.fn()}
        onContinue={vi.fn()}
        onAbandon={vi.fn()}
        onRefresh={vi.fn()}
        refreshing={false}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Abandon reset" }));
    expect(screen.getByText(/Some local backup archives were already deleted by this run/)).toBeInTheDocument();
    expect(screen.queryByText(/inspect or restore from backup\./)).not.toBeInTheDocument();
    partialRender.unmount();
  });

  it("L-25cc: binds acknowledgements and typed host to previewToken in the same render (before effects) so refreshing to a new token clears inputs, sets aria-disabled, and blocks submit without remounting", async () => {
    const user = userEvent.setup();
    const firstToken = ["preview", "tok", "a"].join("-");
    const nextToken = ["preview", "tok", "b"].join("-");
    const onConfirm = vi.fn();
    let sawFirstRenderCleared = false;
    let hostInputBefore: HTMLInputElement | null = null;
    let boxesBefore: HTMLElement[] = [];

    function StatefulTokenHarness() {
      const [token, setToken] = useState(firstToken);
      const preview: PreviewView = { ...previewFixture, previewToken: token };

      useLayoutEffect(() => {
        if (token !== nextToken) return;
        const boxes = screen.getAllByRole("checkbox");
        const hostInput = screen.getByLabelText(/Type the canonical host name/i) as HTMLInputElement;
        const submitBtn = screen.getByRole("button", { name: "Schedule factory reset" });
        // Prove PreviewConfirmPanel stayed mounted (same DOM nodes, not a remount).
        expect(hostInput).toBe(hostInputBefore);
        expect(boxes).toHaveLength(boxesBefore.length);
        boxes.forEach((box, idx) => {
          expect(box).toBe(boxesBefore[idx]);
          expect(box).not.toBeChecked();
        });
        expect(hostInput.value).toBe("");
        expect(submitBtn).toHaveAttribute("aria-disabled", "true");
        // Activating the submit control during the very first render with the new token must send nothing.
        fireEvent.click(submitBtn);
        expect(onConfirm).not.toHaveBeenCalled();
        sawFirstRenderCleared = true;
      }, [token]);

      return (
        <>
          <button type="button" onClick={() => setToken(nextToken)}>
            Switch preview token
          </button>
          <PreviewConfirmPanel
            preview={preview}
            confirmPending={false}
            confirmError={null}
            previewStale={false}
            onConfirm={onConfirm}
            onRefreshPreview={vi.fn()}
            onBack={vi.fn()}
          />
        </>
      );
    }

    renderUi(<StatefulTokenHarness />);

    // Capture DOM nodes before ticking/typing so we can prove no remount occurs on token switch.
    boxesBefore = screen.getAllByRole("checkbox");
    hostInputBefore = screen.getByLabelText(/Type the canonical host name/i) as HTMLInputElement;

    // Tick every required acknowledgement and type the canonical host.
    for (const box of boxesBefore) {
      await user.click(box);
    }
    await user.type(hostInputBefore, "portal.example.test");
    const submitBtn = screen.getByRole("button", { name: "Schedule factory reset" });
    expect(submitBtn).not.toHaveAttribute("aria-disabled");

    // Switch previewToken inside the same mounted provider tree: same-render derivation clears boxes, host, and aria-disabled before effects run.
    await user.click(screen.getByRole("button", { name: "Switch preview token" }));
    expect(sawFirstRenderCleared).toBe(true);
    expect(screen.getByLabelText(/Type the canonical host name/i)).toBe(hostInputBefore);
    await user.click(screen.getByRole("button", { name: "Schedule factory reset" }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("N-25cg (c): pins onStartAnother ref reset so a stale current poll after Abandon never bounces back to the report on Return to readiness checks", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const pausedRun: RunView = {
        ...scheduledRunFixture,
        runId: "run_n25cg_c",
        state: "paused",
        startedAt: "2026-12-23T20:10:00.000Z",
        stage: "orders",
        stageIndex: 3,
        can: { cancel: false, start: false, continue: true, abandon: true },
      };
      const abandonedRun: RunView = {
        ...pausedRun,
        state: "abandoned",
        finishedAt: "2026-12-23T20:15:00.000Z",
        abandonedBy: "administrator",
        can: { cancel: false, start: false, continue: false, abandon: false },
      };

      let abandoned = false;
      let staleCurrentAfterAbandon = 1;
      const reportSpy = vi.fn(() => abandonedRun);

      renderConsole(<FactoryResetPage />, {
        "factoryReset.readiness": () => ({
          ...readyFixture,
          canPreview: abandoned && staleCurrentAfterAbandon === 0,
          openRun: abandoned && staleCurrentAfterAbandon === 0 ? null : pausedRun,
          lastRun: abandoned
            ? {
                runId: abandonedRun.runId,
                state: "abandoned",
                finishedAt: abandonedRun.finishedAt!,
              }
            : null,
        }),
        "factoryReset.current": () => {
          if (!abandoned) return pausedRun;
          if (staleCurrentAfterAbandon > 0) {
            staleCurrentAfterAbandon -= 1;
            return pausedRun;
          }
          return null;
        },
        "factoryReset.report": reportSpy,
        "factoryReset.abandon": () => {
          abandoned = true;
          return abandonedRun;
        },
      });

      await user.click(await screen.findByRole("button", { name: "Abandon reset" }));
      await user.type(
        screen.getByLabelText("Type this installation's canonical host name to abandon"),
        "portal.example.test",
      );
      await user.click(screen.getByRole("button", { name: "Confirm abandon" }));

      // Stale current poll returns pausedRun once (re-arming lastActiveRunIdRef), then poll settles to null and shows report.
      await vi.advanceTimersByTimeAsync(5_500);
      await screen.findByRole("heading", { level: 2, name: "Factory reset abandoned" });

      // Clicking Return to readiness checks relies on onStartAnother clearing lastActiveRunIdRef/handledEndedRunIdRef.
      await user.click(screen.getByRole("button", { name: "Return to readiness checks" }));
      await screen.findByRole("button", { name: "Preview factory reset" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(reportSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole("heading", { level: 2, name: "Factory reset abandoned" })).not.toBeInTheDocument();
      await waitFor(() => {
        const readinessH2 = screen.getByRole("heading", {
          level: 2,
          name: "Latest factory reset run: abandoned",
        });
        expect(document.activeElement).toBe(readinessH2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("N-25cg (d): polls failed runs through the readiness.openRun fallback branch when initial factoryReset.current errors", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const failedRun: RunView = {
        ...scheduledRunFixture,
        runId: "run_n25cg_d",
        state: "failed",
        startedAt: "2026-12-23T20:10:00.000Z",
        stage: "orders",
        stageIndex: 3,
        plainStatus: "Failed at orders stage.",
        can: { cancel: false, start: false, continue: true, abandon: true },
      };
      const abandonedReport: RunView = {
        ...failedRun,
        state: "abandoned",
        finishedAt: "2026-12-23T20:20:00.000Z",
        abandonedBy: "administrator",
        plainStatus: "Abandoned by another administrator.",
        can: { cancel: false, start: false, continue: false, abandon: false },
      };

      let currentCalls = 0;
      renderConsole(<FactoryResetPage />, {
        "factoryReset.readiness": () => ({
          ...readyFixture,
          canPreview: currentCalls >= 2,
          openRun: currentCalls >= 2 ? null : failedRun,
        }),
        "factoryReset.current": () => {
          currentCalls += 1;
          if (currentCalls === 1) {
            throw new FakeTrpcError(503, {
              domainCode: "TEMPORARY_UNAVAILABLE",
              reasonCode: "TEMPORARY_UNAVAILABLE",
              safeMessage: "Temporary error loading current run.",
              requestId: "req_n25cg_d",
            });
          }
          return null;
        },
        "factoryReset.report": () => abandonedReport,
      });

      // Wait for initial current call to error while RunActivePanel renders from readiness.openRun (failed).
      await screen.findByRole("heading", { level: 2, name: "Factory reset failed" });
      await waitFor(() => {
        expect(currentCalls).toBe(1);
      });

      // Because currentQuery.state.status is "error", refetchInterval must consult readiness.openRun.state === "failed".
      await vi.advanceTimersByTimeAsync(5_500);

      await waitFor(() => {
        expect(currentCalls).toBeGreaterThanOrEqual(2);
      });
      await screen.findByRole("heading", { level: 2, name: "Factory reset abandoned" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("N-25cl: Schedule factory reset exposes a visible aria-describedby hint listing missing items with reserved height and >=4.5:1 contrast, without altering handleSubmit", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const twoAckPreview: PreviewView = {
      ...previewFixture,
      requiredAcknowledgements: ["evidence_exported", "no_off_box_evidence"],
    };

    const view = renderUi(
      <PreviewConfirmPanel
        preview={twoAckPreview}
        confirmPending={false}
        confirmError={null}
        previewStale={false}
        onConfirm={onConfirm}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );

    const scheduleBtn = screen.getByRole("button", { name: "Schedule factory reset" });
    expect(scheduleBtn).toHaveAttribute("aria-disabled", "true");
    expect(scheduleBtn).toHaveAttribute("aria-describedby", "factory-reset-schedule-hint");

    const hintEl = document.getElementById("factory-reset-schedule-hint");
    expect(hintEl).not.toBeNull();
    expect(hintEl).toBeVisible();
    // Contrast token (>=4.5:1 in light and dark) and measured height/wrapping to avoid layout shift at 320 px (4 lines = 5rem) and >=640 px (2 lines = 2.5rem).
    expect(hintEl?.className).toContain("text-body");
    expect(hintEl?.className).toContain("min-h-[5rem]");
    expect(hintEl?.className).toContain("sm:min-h-[2.5rem]");
    expect(hintEl?.className).toContain("[overflow-wrap:anywhere]");
    expect(hintEl).toHaveTextContent(
      "To schedule, complete all required acknowledgements and type the canonical host name.",
    );

    // Existing handleSubmit guard still blocks submission while aria-disabled.
    await user.click(scheduleBtn);
    expect(onConfirm).not.toHaveBeenCalled();

    // Completing 1 of 2 acknowledgements updates the hint to singular remaining acknowledgement.
    const [firstBox, secondBox] = screen.getAllByRole("checkbox");
    expect(firstBox).toBeDefined();
    expect(secondBox).toBeDefined();
    await user.click(firstBox!);
    expect(hintEl).toHaveTextContent(
      "To schedule, complete the remaining acknowledgement and type the canonical host name.",
    );

    // Completing the second acknowledgement narrows the hint to the host name only.
    await user.click(secondBox!);
    expect(hintEl).toHaveTextContent("To schedule, type the canonical host name.");

    // Typing the canonical host clears the hint, removes aria-describedby, and keeps the hint <p> mounted (no layout shift).
    await user.type(screen.getByLabelText(/Type the canonical host name/i), twoAckPreview.confirmationHost);
    expect(scheduleBtn).not.toHaveAttribute("aria-disabled");
    expect(scheduleBtn).not.toHaveAttribute("aria-describedby");
    expect(document.getElementById("factory-reset-schedule-hint")).toBe(hintEl);
    expect(hintEl?.textContent).toBe("");
    view.unmount();

    // Stale preview adds the stale-preview refresh instruction to the hint.
    const staleView = renderUi(
      <PreviewConfirmPanel
        preview={previewFixture}
        confirmPending={false}
        confirmError={null}
        previewStale={true}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    const staleBtn = screen.getByRole("button", { name: "Schedule factory reset" });
    expect(staleBtn).toHaveAttribute("aria-describedby", "factory-reset-schedule-hint");
    expect(document.getElementById("factory-reset-schedule-hint")).toHaveTextContent(
      "To schedule, complete all required acknowledgements, type the canonical host name, and refresh the stale preview.",
    );
    staleView.unmount();

    // Expired preview names the expired preview refresh instruction.
    const expiredView = renderUi(
      <PreviewConfirmPanel
        preview={{ ...previewFixture, expiresAt: "2020-01-01T00:00:00.000Z" }}
        confirmPending={false}
        confirmError={null}
        previewStale={false}
        onConfirm={vi.fn()}
        onRefreshPreview={vi.fn()}
        onBack={vi.fn()}
      />,
    );
    expect(document.getElementById("factory-reset-schedule-hint")).toHaveTextContent(
      "To schedule, complete all required acknowledgements, type the canonical host name, and refresh the expired preview.",
    );
    expiredView.unmount();
  });

  it("Q25-14 / N-25ck / N-25cr: REASON_FALLBACK_MESSAGES pins plain-language MANIFEST_CHANGED and CONFIGURATION_GROUP_TOO_LARGE copy", () => {
    expect(REASON_FALLBACK_MESSAGES.MANIFEST_CHANGED).toBe(
      "The server release changed while this reset was open. Cancel this scheduled reset (or abandon it if it has already started), then preview again.",
    );
    expect(REASON_FALLBACK_MESSAGES.CONFIGURATION_GROUP_TOO_LARGE).toBe(
      "One type of configuration has more records than a reset can erase in one safe step. Reduce the number of those records, then preview again. If a reset has already started, abandon it first.",
    );
  });
});
