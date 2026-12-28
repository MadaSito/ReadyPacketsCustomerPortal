import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { ReactElement } from "react";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import { Route } from "wouter";
import type { AppRouter } from "@server/trpc/root";
import { JOB_INTERRUPTED_SUPERSEDED, JOB_INTERRUPTED_SUPERSEDED_LABEL, SCHEDULE_ATTENTION_TITLE } from "@shared/jobInterruptions";
import { RouteFocus } from "@/app/RouteFocus";
import type { AuthApi } from "@/lib/authApi";
import { TRPCProvider } from "@/lib/trpc";
import { pageA11y } from "@/test/a11y";
import { createTestQueryClient, expectNoAxeViolations, fakeAuthApi, renderUi } from "@/ui/testing";
import { CustomerMaintenanceBanner } from "./CustomerMaintenanceBanner";
import JobDetailPage from "./pages/JobDetailPage";
import JobsPage from "./pages/JobsPage";
import MailPage from "./pages/MailPage";
import MaintenancePage from "./pages/MaintenancePage";
import SchedulesPage from "./pages/SchedulesPage";

const jobId = "01JD0000000000000000000001";
const mailId = "01JD0000000000000000000002";
const date = new Date("2026-11-20T12:00:00.000Z");
const customerOff = { enabled: false, message: "", startsAt: null, endsAt: null, active: false, phase: "off", version: 0 };
const workerOpen = { active: false, running: 0, unresolved: 0, state: "open" };

const emptyAwaiting = { total: 0, byType: [], jobs: [], truncated: false, batchMax: 100 };

class FakeTrpcError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly safe: {
      domainCode: string;
      reasonCode: string;
      safeMessage: string;
      details?: Record<string, unknown>;
      requestId: string;
    },
  ) {
    super(safe.safeMessage);
  }
}

function renderConsole(
  page: ReactElement,
  records: Record<string, (input: unknown) => unknown>,
  path?: string,
  api?: AuthApi,
) {
  const queryClient = createTestQueryClient();
  const client = createTRPCClient<AppRouter>({
    links: [httpBatchLink({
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
    })],
  });
  return renderUi(page, {
    queryClient, path, api, wrapper: (ui) => <TRPCProvider trpcClient={client} queryClient={queryClient}>{ui}</TRPCProvider>,
  });
}

describe("Jobs administration pages", () => {
  it("displays unknown outcomes distinctly in the list and links to job details", async () => {
    renderConsole(<JobsPage />, {
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => ({
        total: 1,
        byType: [{ type: "test.delivery", count: 1, externalEffect: true }],
        jobs: [{ publicId: jobId, type: "test.delivery" }],
        truncated: false,
        batchMax: 100,
      }),
      "jobs.admin.list": () => ({
        items: [{ publicId: jobId, type: "test.delivery", state: "unknown", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date }],
        nextCursor: null,
      }),
    });
    const table = await screen.findByRole("table", { name: "Background jobs" });
    expect(within(table).getByText("Unknown outcome")).toBeInTheDocument();
    expect(within(table).getByText("Awaiting reconciliation")).toBeInTheDocument();
    expect(within(table).getByRole("link", { name: `Details for job ${jobId}` })).toHaveAttribute("href", `/admin/jobs/${jobId}`);
    await expectNoAxeViolations();
  });

  it("gives the unknown job an audit link and does not offer retry", async () => {
    renderConsole(<Route path="/admin/jobs/:jobId" component={JobDetailPage} />, {
      "jobs.admin.detail": () => ({
        publicId: jobId, type: "job.external", state: "unknown", correlationId: "workflow_one",
        attempt: 1, maxAttempts: 1, createdAt: date, updatedAt: date, runAt: date, reconciledAt: null,
        attempts: [{ attempt: 1, state: "interrupted", reasonCode: "JOB_LEASE_EXPIRED", startedAt: date, finishedAt: date }],
      }),
    }, `/admin/jobs/${jobId}`);
    expect(await screen.findByRole("link", { name: "View audit trail" })).toHaveAttribute("href", "/admin/audit?correlationId=workflow_one");
    expect(screen.getByRole("button", { name: "Record reconciliation" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry job" })).not.toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("shows holds and provider acceptance distinctly and offers resend only for held mail", async () => {
    renderConsole(<MailPage />, {
      "jobs.admin.listMail": () => ({
        items: [
          { publicId: mailId, template: "test.held", state: "held", canResend: true, updatedAt: date },
          { publicId: jobId, template: "test.accepted", state: "accepted", canResend: false, updatedAt: date },
        ],
        nextCursor: null,
      }),
    });
    const table = await screen.findByRole("table", { name: "Outgoing mail" });
    expect(within(table).getByText("Held: mail not configured")).toBeInTheDocument();
    expect(within(table).getByText("Provider accepted")).toBeInTheDocument();
    expect(within(table).getByRole("button", { name: `Resend message ${mailId}` })).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: `Resend message ${jobId}` })).not.toBeInTheDocument();
    expect(screen.getByText("Acceptance is not delivery")).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("warns about duplicates before explicitly resending unknown mail and labels the queued attempt", async () => {
    const user = userEvent.setup();
    const resend = vi.fn(() => ({ jobId }));
    renderConsole(<MailPage />, {
      "jobs.admin.listMail": () => ({
        items: [{ publicId: mailId, template: "test.unknown", state: "unknown", generation: 1,
          correlationId: "test_mail", canResend: true, updatedAt: date }], nextCursor: null,
      }),
      "jobs.admin.resend": resend,
      "jobs.admin.mailDetail": () => ({ attempts: [{
        generation: 2, purpose: "manual_resend_after_unknown", transport: null, state: "queued", finishedAt: date,
      }] }),
    });
    const outgoing = await screen.findByRole("table", { name: "Outgoing mail" });
    await user.click(within(outgoing).getByRole("button", { name: `Resend message ${mailId}` }));
    const dialog = screen.getByRole("alertdialog", { name: "Resend after an unknown outcome?" });
    expect(within(dialog).getByText(/recipient may receive the message twice/i)).toBeVisible();
    expect(resend).not.toHaveBeenCalled();
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Acknowledge risk and queue resend" }));
    expect(await screen.findByText(/it has not been sent/i)).toBeVisible();
    expect(resend).toHaveBeenCalledExactlyOnceWith({ publicId: mailId, expectedGeneration: 1, acknowledgeDuplicateRisk: true });
    await user.click(within(outgoing).getByRole("button", { name: `Attempts for message ${mailId}` }));
    const history = await screen.findByRole("table", { name: "Message attempt history" });
    expect(await within(history).findByText("Manual resend after unknown outcome")).toBeVisible();
  });

  it("displays both retained bodies without interpreting HTML or caching the mutation", async () => {
    const user = userEvent.setup();
    const html = '<img src="https://remote.example.test/pixel"><a href="https://remote.example.test/">[REDACTED]</a>';
    const load = vi.fn(() => ({ to: "recipient@example.test", subject: "Retained", text: "[REDACTED]", html }));
    const view = renderConsole(<MailPage />, {
      "jobs.admin.listMail": () => ({
        items: [{ publicId: mailId, template: "test.retained", state: "accepted", canViewContent: true, updatedAt: date }],
        nextCursor: null,
      }),
      "jobs.mail.content": load,
    });
    const table = await screen.findByRole("table", { name: "Outgoing mail" });
    const opener = within(table).getByRole("button", { name: `View message ${mailId}` });
    expect(load).not.toHaveBeenCalled();
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Retained message" });
    expect(load).toHaveBeenCalledWith({ publicId: mailId });
    expect(within(dialog).getByRole("region", { name: "Plain-text body" })).toHaveTextContent("[REDACTED]");
    expect(within(dialog).getByRole("region", { name: "HTML source (not rendered)" })).toHaveTextContent(html);
    expect(dialog.querySelector("img,a,iframe")).toBeNull();
    expect(view.queryClient.getMutationCache().getAll()).toHaveLength(0);
    await expectNoAxeViolations();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Retained message" })).not.toBeInTheDocument();
  });

  it("shows factual expired wording and valid-until timestamp on /admin/mail", async () => {
    const validUntil = new Date("2026-12-31T15:00:00Z");
    renderConsole(<MailPage />, {
      "jobs.admin.listMail": () => ({
        items: [
          {
            publicId: mailId,
            template: "order.ready",
            state: "expired",
            generation: 1,
            correlationId: "corr_expired",
            canResend: false,
            expiresAt: date,
            updatedAt: date,
          },
          {
            publicId: jobId,
            template: "order.update",
            state: "failed",
            generation: 1,
            correlationId: "corr_resendable",
            canResend: true,
            expiresAt: validUntil,
            updatedAt: date,
          },
        ],
        nextCursor: null,
      }),
    });
    const table = await screen.findByRole("table", { name: "Outgoing mail" });
    expect(
      within(table).getByText("Not sent within its validity window; content removed and cannot be resent."),
    ).toBeInTheDocument();
    expect(within(table).getByText(/Valid until/)).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: `Resend message ${mailId}` })).not.toBeInTheDocument();
    expect(within(table).getByRole("button", { name: `Resend message ${jobId}` })).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("reveals captured mail only on request and keeps it out of the mutation cache", async () => {
    const user = userEvent.setup();
    const html = '<p><a href="https://example.test">Synthetic delivery source</a></p>';
    const load = vi.fn(() => ({ to: "preview@example.test", subject: "Preview", text: "<a>Example preview text</a>", html }));
    const view = renderConsole(<MailPage />, {
      "jobs.admin.listMail": () => ({
        items: [{ publicId: mailId, template: "test.captured", state: "captured", canViewCapture: true, updatedAt: date }],
        nextCursor: null,
      }),
      "jobs.admin.capture": load,
    });
    const table = await screen.findByRole("table", { name: "Outgoing mail" });
    const opener = within(table).getByRole("button", { name: `View capture for message ${mailId}` });
    expect(load).not.toHaveBeenCalled();
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Captured mail" });
    expect(load).toHaveBeenCalledWith({ publicId: mailId });
    expect(within(dialog).getByText("<a>Example preview text</a>")).toBeInTheDocument();
    expect(within(dialog).getByText(html)).toBeInTheDocument();
    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(view.queryClient.getMutationCache().getAll()).toHaveLength(0);
    await user.click(within(dialog).getByRole("button", { name: "Close dialog" }));
    expect(screen.queryByText("<a>Example preview text</a>")).not.toBeInTheDocument();
  });

  it("shows the next slot as paused while maintenance is on", async () => {
    renderConsole(<SchedulesPage />, {
      "jobs.admin.schedules": () => ({ paused: true, items: [{ name: "test.daily", everyMs: 86_400_000, nextSlot: date, last: null }] }),
    });
    const table = await screen.findByRole("table", { name: "Recurring work" });
    expect(within(table).getByText("Every 1 day")).toBeInTheDocument();
    expect(within(table).getByText("Paused")).toBeInTheDocument();
    expect(screen.getByText("Schedules paused")).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("includes the visible View job label in the schedule link's accessible name", async () => {
    renderConsole(<SchedulesPage />, {
      "jobs.admin.schedules": () => ({ paused: false, items: [
        { name: "test.daily", everyMs: 86_400_000, nextSlot: date, last: { slot: date, state: "completed", jobId } },
      ] }),
    });
    const table = await screen.findByRole("table", { name: "Recurring work" });
    const link = within(table).getByRole("link", { name: "View job for test.daily" });
    expect(link).toHaveAttribute("href", `/admin/jobs/${jobId}`);
    expect(within(link).getByText("View job")).toBeVisible();
    await expectNoAxeViolations(table);
  });

  it("confirms before enabling maintenance and blocks reopening with unresolved work", async () => {
    const user = userEvent.setup();
    let active = false;
    const toggle = vi.fn((raw: unknown) => {
      expect(raw).toEqual({ active: true, expectedActive: false });
      active = true;
      return { active };
    });
    renderConsole(<MaintenancePage />, {
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.maintenance": () => active
        ? { active, running: 0, unresolved: 1, state: "unproved" }
        : { active, running: 0, unresolved: 0, state: "open" },
      "jobs.admin.setMaintenance": toggle,
      "jobs.admin.customerMaintenance": () => customerOff,
    });
    await user.click(await screen.findByRole("button", { name: "Start maintenance" }));
    const dialog = screen.getByRole("alertdialog", { name: "Start maintenance?" });
    expect(toggle).not.toHaveBeenCalled();
    await expectNoAxeViolations(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Start maintenance" }));
    expect(await screen.findByRole("button", { name: "End maintenance" })).toBeDisabled();
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Maintenance remains on")).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("confirms customer access changes independently and explicitly confirms ending sessions", async () => {
    const user = userEvent.setup();
    let settings = customerOff;
    const save = vi.fn((input: unknown) => {
      expect(input).toEqual({ enabled: true, message: "Planned maintenance", startsAt: null, endsAt: null, expectedVersion: 0 });
      settings = { ...customerOff, enabled: true, active: true, message: "Planned maintenance", phase: "active", version: 1 };
      return settings;
    });
    const end = vi.fn(() => ({ ended: 3 }));
    renderConsole(<MaintenancePage />, {
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.maintenance": () => workerOpen,
      "jobs.admin.customerMaintenance": () => settings,
      "jobs.admin.setCustomerMaintenance": save,
      "jobs.admin.endCustomerSessions": end,
    });
    await user.click(await screen.findByRole("checkbox", { name: "Enable customer maintenance" }));
    await user.type(screen.getByRole("textbox", { name: "Public message" }), "Planned maintenance");
    await user.click(screen.getByRole("button", { name: "Review customer access change" }));
    const review = screen.getByRole("alertdialog", { name: "Save customer maintenance settings?" });
    expect(save).not.toHaveBeenCalled();
    await expectNoAxeViolations(review);
    await user.click(within(review).getByRole("button", { name: "Save settings" }));
    const revoke = await screen.findByRole("button", { name: "End customer sessions now" });
    expect(save).toHaveBeenCalledTimes(1);
    expect(end).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Start maintenance" })).toBeEnabled();
    await user.click(revoke);
    const dialog = screen.getByRole("alertdialog", { name: "End all customer sessions?" });
    const confirm = within(dialog).getByRole("button", { name: "End customer sessions" });
    expect(confirm).toBeDisabled();
    await expectNoAxeViolations(dialog);
    await user.type(within(dialog).getByRole("textbox", { name: /type end customer sessions/i }), "END CUSTOMER SESSIONS");
    await user.click(confirm);
    expect(await screen.findByText("3 customer sessions ended.")).toBeVisible();
    expect(end).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("renders customer maintenance status as inert text and includes the UTC expected end", async () => {
    renderConsole(<CustomerMaintenanceBanner />, {
      "jobs.maintenance.customerAccess": () => ({ active: true, message: "<img src=/public>", expectedEnd: date.toISOString() }),
    });
    const message = await screen.findByText("<img src=/public>");
    expect(message).toBeVisible();
    const banner = message.closest('[role="status"]');
    expect(banner).not.toBeNull();
    expect(banner?.querySelector("img")).toBeNull();
    expect(banner?.querySelector("time")).toHaveAttribute("datetime", date.toISOString());
  });

  pageA11y("Maintenance console and customer banner", async () => {
    renderConsole(<main id="main">
      <CustomerMaintenanceBanner />
      <MaintenancePage />
      <RouteFocus title="Maintenance" path="/admin/maintenance" />
    </main>, {
      "jobs.maintenance.customerAccess": () => ({ active: true, message: "Planned maintenance", expectedEnd: date.toISOString() }),
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.maintenance": () => workerOpen,
      "jobs.admin.customerMaintenance": () => ({ ...customerOff, enabled: true, active: true, phase: "active" }),
    }, "/admin/maintenance");
    await screen.findByText("Planned maintenance");
    await screen.findByRole("button", { name: "End customer sessions now" });
  });

  it("shows the superseded reason under Status in the list and in Summary Reason on detail", async () => {
    const view = renderConsole(<JobsPage />, {
      "jobs.admin.scheduleAttention": () => ({ items: [] }),
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.list": () => ({
        items: [
          { publicId: jobId, type: "audit.chain.seal", state: "failed", reconciledAt: null, reasonCode: JOB_INTERRUPTED_SUPERSEDED, attempt: 1, maxAttempts: 1, updatedAt: date },
        ],
        nextCursor: null,
      }),
    });
    const table = await screen.findByRole("table", { name: "Background jobs" });
    expect(within(table).getByText(JOB_INTERRUPTED_SUPERSEDED_LABEL)).toBeInTheDocument();
    // Columns: Select, Job type, Status (includes reconciliation state), Attempts, Updated, Actions (6 headers).
    expect(within(table).getAllByRole("columnheader")).toHaveLength(6);
    await expectNoAxeViolations();
    view.unmount();

    renderConsole(<Route path="/admin/jobs/:jobId" component={JobDetailPage} />, {
      "jobs.admin.detail": () => ({
        publicId: jobId, type: "audit.chain.seal", state: "failed", reasonCode: JOB_INTERRUPTED_SUPERSEDED,
        correlationId: "corr_superseded", allowRetry: false,
        attempt: 1, maxAttempts: 1, createdAt: date, updatedAt: date, runAt: date, reconciledAt: null,
        attempts: [{ attempt: 1, state: "interrupted", reasonCode: "JOB_WORKER_STOPPED", startedAt: date, finishedAt: date }],
      }),
    }, `/admin/jobs/${jobId}`);
    expect(await screen.findByText(JOB_INTERRUPTED_SUPERSEDED_LABEL)).toBeInTheDocument();
    await expectNoAxeViolations();
  });

  it("renders R12 schedule attention callouts on /admin/jobs with 99+ cap and filters the list via Show these runs", async () => {
    const user = userEvent.setup();
    const list = vi.fn((input: unknown) => ({
      items: [
        { publicId: jobId, type: (input as { type?: string } | undefined)?.type ?? "audit.chain.seal", state: "failed", reconciledAt: null, reasonCode: JOB_INTERRUPTED_SUPERSEDED, attempt: 1, maxAttempts: 1, updatedAt: date },
      ],
      nextCursor: null,
    }));
    renderConsole(<JobsPage />, {
      "jobs.admin.scheduleAttention": () => ({
        items: [
          {
            scheduleName: "audit.chain.seal",
            jobType: "audit.chain.seal",
            streakLength: 4,
            since: date,
            lastReasonCode: JOB_INTERRUPTED_SUPERSEDED,
            latestJobPublicId: jobId,
          },
          {
            scheduleName: "http.rate_limit.cleanup",
            jobType: "http.rate_limit.cleanup",
            streakLength: 120,
            since: date,
            lastReasonCode: JOB_INTERRUPTED_SUPERSEDED,
            latestJobPublicId: mailId,
          },
        ],
      }),
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.list": list,
    });
    await screen.findByRole("heading", { name: SCHEDULE_ATTENTION_TITLE });
    const attention = document.querySelector("[data-rp-schedule-attention]") as HTMLElement;
    const statusRegions = within(attention).getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0]).toHaveTextContent("2 scheduled jobs are not completing");
    expect(within(attention).queryByRole("alert")).not.toBeInTheDocument();
    expect(within(attention).queryByRole("button")).not.toBeInTheDocument();

    expect(attention).toHaveTextContent("audit.chain.seal has not completed for 4 scheduled runs in a row, since");
    expect(attention).toHaveTextContent("Open its runs below and check the reason of the latest one.");
    expect(attention).toHaveTextContent("http.rate_limit.cleanup has not completed for more than 99 scheduled runs in a row, since");

    const showLinks = within(attention).getAllByRole("link", { name: "Show these runs" });
    expect(showLinks).toHaveLength(2);
    await user.click(showLinks[0]!);
    expect(await screen.findByText(/Job type:/)).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ type: "audit.chain.seal" }));
    await expectNoAxeViolations();
  });

  it("renders R12 schedule attention callout on /admin/maintenance linking to /admin/jobs with no button", async () => {
    renderConsole(<MaintenancePage />, {
      "jobs.admin.scheduleAttention": () => ({
        items: [
          {
            scheduleName: "audit.chain.seal",
            jobType: "audit.chain.seal",
            streakLength: 3,
            since: date,
            lastReasonCode: JOB_INTERRUPTED_SUPERSEDED,
            latestJobPublicId: jobId,
          },
        ],
      }),
      "jobs.admin.maintenance": () => workerOpen,
      "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
      "jobs.admin.customerMaintenance": () => customerOff,
    });
    await screen.findByRole("heading", { name: SCHEDULE_ATTENTION_TITLE });
    const attention = document.querySelector("[data-rp-schedule-attention]") as HTMLElement;
    const statusRegions = within(attention).getAllByRole("status");
    expect(statusRegions).toHaveLength(1);
    expect(statusRegions[0]).toHaveTextContent("1 scheduled job is not completing");
    expect(within(attention).queryByRole("alert")).not.toBeInTheDocument();
    expect(attention).toHaveTextContent("audit.chain.seal has not completed for 3 scheduled runs in a row, since");
    expect(attention).toHaveTextContent("Open Jobs and check the reason of the latest run.");
    expect(attention).not.toHaveTextContent("Open its runs below");
    expect(within(attention).getByRole("link", { name: "Open Jobs" })).toHaveAttribute("href", "/admin/jobs");
    expect(within(attention).queryByRole("button")).not.toBeInTheDocument();
    await expectNoAxeViolations();
  });

  describe("Increment 22: bulk reconciliation of unknown-outcome jobs", () => {
    const idA = "01JD0000000000000000000011";
    const idB = "01JD0000000000000000000012";
    const idC = "01JD0000000000000000000013";
    const idD = "01JD0000000000000000000014";

    it("C1 & C2: shows per-row reconciliation status, filters via Awaiting reconciliation, and disables non-awaiting checkboxes", async () => {
      const user = userEvent.setup();
      const list = vi.fn(() => ({
        items: [
          { publicId: idA, type: "audit.chain.seal", state: "unknown", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date },
          { publicId: idB, type: "jobs.mail.deliver", state: "unknown", reconciledAt: date, attempt: 1, maxAttempts: 1, updatedAt: date },
          { publicId: idC, type: "storage.copy_file", state: "completed", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date },
        ],
        nextCursor: null,
      }));
      renderConsole(<JobsPage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.awaitingReconciliation": () => ({
          total: 1,
          byType: [{ type: "audit.chain.seal", count: 1, externalEffect: false }],
          jobs: [{ publicId: idA, type: "audit.chain.seal" }],
          truncated: false,
          batchMax: 100,
        }),
        "jobs.admin.list": list,
      });

      const table = await screen.findByRole("table", { name: "Background jobs" });
      expect(within(table).getByText("Awaiting reconciliation")).toBeInTheDocument();
      expect(within(table).getByText("Recorded")).toBeInTheDocument();

      const checkboxes = within(table).getAllByRole("checkbox");
      // Header + 3 rows
      expect(checkboxes).toHaveLength(4);
      expect(checkboxes[1]).toBeEnabled();
      expect(checkboxes[2]).toBeDisabled();
      expect(checkboxes[3]).toBeDisabled();
      expect(checkboxes[1]).toHaveAccessibleName(/Select audit\.chain\.seal updated/);

      const shortcut = screen.getByRole("button", { name: "Awaiting reconciliation (1)" });
      await user.click(shortcut);
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ state: "unknown", unreconciledOnly: true }));
      await expectNoAxeViolations();
    });

    it("C2: shows the server cap notice when awaitingReconciliation is truncated", async () => {
      const user = userEvent.setup();
      renderConsole(<JobsPage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.awaitingReconciliation": () => ({
          total: 5,
          byType: [{ type: "audit.chain.seal", count: 5, externalEffect: false }],
          jobs: [
            { publicId: idA, type: "audit.chain.seal" },
            { publicId: idB, type: "audit.chain.seal" },
          ],
          truncated: true,
          batchMax: 2,
        }),
        "jobs.admin.list": () => ({
          items: [
            { publicId: idA, type: "audit.chain.seal", state: "unknown", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date },
          ],
          nextCursor: null,
        }),
      });

      const selectAllBtn = await screen.findByRole("button", { name: "Select first 2 of 5 awaiting reconciliation" });
      expect(screen.getAllByText(/remaining 3/i)).toHaveLength(1);
      await user.click(selectAllBtn);
      expect(screen.getByText(/2 jobs selected for reconciliation/)).toBeInTheDocument();
      expect(screen.getByText(/Selected the first 2 oldest jobs awaiting reconciliation \(maximum 2 per batch\)\. Run this action again for the remaining 3\./)).toBeInTheDocument();
      // Only one over-cap notice is shown when rows are selected (not both static and selection notices).
      expect(screen.getAllByText(/remaining 3/i)).toHaveLength(1);
    });

    it("C3 & C7: housekeeping-only batch omits external tick, validates RECONCILED word, runs one step-up, and updates only after server answer", async () => {
      const user = userEvent.setup();
      let reconciled = false;
      let stepUpCalls = 0;
      let mutationAttempt = 0;
      const reconcileMany = vi.fn((_input: unknown) => {
        mutationAttempt += 1;
        if (mutationAttempt === 1) {
          throw new FakeTrpcError(403, {
            domainCode: "STEP_UP_REQUIRED",
            reasonCode: "STEP_UP_REQUIRED",
            safeMessage: "Please verify your identity to continue.",
            requestId: "req_stepup",
          });
        }
        reconciled = true;
        return {
          batchId: "01JD0000000000000000000099",
          requestId: "req_batch_99",
          items: [
            { publicId: idA, outcome: "reconciled", jobType: "audit.chain.seal", reconciledAt: date },
            { publicId: idB, outcome: "reconciled", jobType: "audit.chain.seal", reconciledAt: date },
          ],
          counts: { requested: 2, reconciled: 2, skipped_already_reconciled: 0, skipped_not_unknown: 0, not_found: 0, failed: 0 },
        };
      });

      const api: AuthApi = {
        ...fakeAuthApi(),
        me: async () => ({
          user: { publicId: "u_admin", role: "admin", name: "Admin User", email: "admin@example.test", status: "active" },
          state: "full",
          pendingSteps: [],
          nextStep: null,
        }),
        assuranceState: async () => ({
          mfaEnrolled: true, recoveryCodesAcknowledged: true, passkeyCount: 0, totpEnrolled: true, recoveryCodesRemaining: 8,
        }),
        stepUp: async () => {
          stepUpCalls += 1;
          return { ok: true };
        },
      };

      renderConsole(<JobsPage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.awaitingReconciliation": () => reconciled
          ? emptyAwaiting
          : {
              total: 2,
              byType: [{ type: "audit.chain.seal", count: 2, externalEffect: false }],
              jobs: [
                { publicId: idA, type: "audit.chain.seal" },
                { publicId: idB, type: "audit.chain.seal" },
              ],
              truncated: false,
              batchMax: 100,
            },
        "jobs.admin.list": () => ({
          items: [
            { publicId: idA, type: "audit.chain.seal", state: "unknown", reconciledAt: reconciled ? date : null, attempt: 1, maxAttempts: 1, updatedAt: date },
            { publicId: idB, type: "audit.chain.seal", state: "unknown", reconciledAt: reconciled ? date : null, attempt: 1, maxAttempts: 1, updatedAt: date },
          ],
          nextCursor: null,
        }),
        "jobs.admin.reconcileMany": reconcileMany,
      }, "/admin/jobs", api);

      await user.click(await screen.findByRole("button", { name: "Select all 2 awaiting reconciliation" }));
      await user.click(screen.getByRole("button", { name: "Record reconciliation for 2 selected" }));

      const dialog = await screen.findByRole("dialog", { name: "Record reconciliation for 2 jobs?" });
      expect(within(dialog).getByText(/nothing to check in other systems/i)).toBeInTheDocument();
      expect(within(dialog).queryByRole("checkbox", { name: /I have checked the other systems/i })).not.toBeInTheDocument();
      const submitBtn = within(dialog).getByRole("button", { name: "Record reconciliation" });
      expect(submitBtn).toBeDisabled();
      await expectNoAxeViolations(dialog);

      await user.type(within(dialog).getByRole("textbox", { name: /type reconciled to confirm/i }), "RECONCILE");
      expect(submitBtn).toBeDisabled();
      await user.type(within(dialog).getByRole("textbox", { name: /type reconciled to confirm/i }), "D");
      expect(submitBtn).toBeEnabled();

      // Still no optimistic change before submitting.
      expect(reconciled).toBe(false);
      await user.click(submitBtn);

      // Step-up dialog opens once for the whole batch.
      const stepUpDialog = await screen.findByRole("dialog", { name: "Confirm it's you" });
      await user.type(within(stepUpDialog).getByLabelText(/^Password/), "synthetic-pass-123");
      await user.type(within(stepUpDialog).getByLabelText(/^6-digit code/), "123456");
      await user.click(within(stepUpDialog).getByRole("button", { name: "Verify" }));

      expect(await screen.findByText("Reconciliation recorded")).toBeInTheDocument();
      expect(screen.getByText("req_batch_99")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy audit reference" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View audit entries for this batch" })).toHaveAttribute(
        "href",
        "/admin/audit?correlationId=req_batch_99",
      );
      expect(screen.getByText("Batch 01JD0000000000000000000099")).toBeInTheDocument();
      await expectNoAxeViolations();
      expect(stepUpCalls).toBe(1);
      expect(reconcileMany).toHaveBeenLastCalledWith({
        publicIds: [idA, idB],
        confirmation: "RECONCILED",
        externalSystemsChecked: false,
      });
      expect(screen.queryByRole("button", { name: /Record reconciliation for/ })).not.toBeInTheDocument();
    });

    it("C3, C4 & L3: external-effect batch requires the checked tick, refetches before reporting unconfirmed items, and keeps only still-awaiting rows selected", async () => {
      const user = userEvent.setup();
      let afterReconcile = false;
      const reconcileMany = vi.fn(() => {
        afterReconcile = true;
        return {
          batchId: "01JD0000000000000000000098",
          requestId: "req_batch_98",
          items: [
            { publicId: idA, outcome: "reconciled", jobType: "storage.copy_file", reconciledAt: date },
            { publicId: idB, outcome: "skipped_already_reconciled", jobType: "jobs.mail.deliver", reconciledAt: date },
            { publicId: idC, outcome: "failed", jobType: "integrations.webhooks.deliver", reconciledAt: null },
            { publicId: idD, outcome: "failed", jobType: "storage.copy_file", reconciledAt: null },
          ],
          counts: { requested: 4, reconciled: 1, skipped_already_reconciled: 1, skipped_not_unknown: 0, not_found: 0, failed: 2 },
        };
      });

      renderConsole(<JobsPage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.awaitingReconciliation": () => (afterReconcile
          ? {
              // Refetched server state: idD is still awaiting, while idC actually committed before timing out.
              total: 1,
              byType: [{ type: "storage.copy_file", count: 1, externalEffect: true }],
              jobs: [{ publicId: idD, type: "storage.copy_file" }],
              truncated: false,
              batchMax: 100,
            }
          : {
              total: 4,
              byType: [
                { type: "integrations.webhooks.deliver", count: 1, externalEffect: true },
                { type: "jobs.mail.deliver", count: 1, externalEffect: true },
                { type: "storage.copy_file", count: 2, externalEffect: true },
              ],
              jobs: [
                { publicId: idA, type: "storage.copy_file" },
                { publicId: idB, type: "jobs.mail.deliver" },
                { publicId: idC, type: "integrations.webhooks.deliver" },
                { publicId: idD, type: "storage.copy_file" },
              ],
              truncated: false,
              batchMax: 100,
            }),
        "jobs.admin.list": () => ({
          items: [
            { publicId: idA, type: "storage.copy_file", state: "unknown", reconciledAt: afterReconcile ? date : null, attempt: 1, maxAttempts: 1, updatedAt: date },
            { publicId: idB, type: "jobs.mail.deliver", state: "unknown", reconciledAt: date, attempt: 1, maxAttempts: 1, updatedAt: date },
            { publicId: idC, type: "integrations.webhooks.deliver", state: "unknown", reconciledAt: afterReconcile ? date : null, attempt: 1, maxAttempts: 1, updatedAt: date },
            { publicId: idD, type: "storage.copy_file", state: "unknown", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date },
          ],
          nextCursor: null,
        }),
        "jobs.admin.reconcileMany": reconcileMany,
      });

      await user.click(await screen.findByRole("button", { name: "Select all 4 awaiting reconciliation" }));
      await user.click(screen.getByRole("button", { name: "Record reconciliation for 4 selected" }));

      const dialog = await screen.findByRole("dialog", { name: "Record reconciliation for 4 jobs?" });
      expect(within(dialog).getByText(/Check the destination folder in SharePoint or OneDrive/i)).toBeInTheDocument();
      expect(within(dialog).getByText(/use Resend on Mail/i)).toBeInTheDocument();
      expect(within(dialog).getByText(/use Redeliver on the webhook deliveries page/i)).toBeInTheDocument();

      const submitBtn = within(dialog).getByRole("button", { name: "Record reconciliation" });
      await user.type(within(dialog).getByRole("textbox", { name: /type reconciled to confirm/i }), "RECONCILED");
      // Still disabled until the external-systems checkbox is ticked.
      expect(submitBtn).toBeDisabled();

      await user.click(within(dialog).getByRole("checkbox", { name: /I have checked the other systems for the job types listed/ }));
      expect(submitBtn).toBeEnabled();
      await expectNoAxeViolations(dialog);

      await user.click(submitBtn);

      expect(
        await screen.findByText(
          "Not confirmed for 2 jobs. The list has been refreshed - any still marked 'Awaiting reconciliation' can be selected and tried again.",
        ),
      ).toBeInTheDocument();
      expect(reconcileMany).toHaveBeenCalledWith({
        publicIds: [idA, idB, idC, idD],
        confirmation: "RECONCILED",
        externalSystemsChecked: true,
      });
      // Non-recorded items are listed individually.
      expect(screen.getByText(idB)).toBeInTheDocument();
      expect(screen.getByText(idC)).toBeInTheDocument();
      expect(screen.getByText(idD)).toBeInTheDocument();
      // Only idD (still awaiting per refetched server state) stays selected; idC (which committed) is cleared.
      expect(screen.getByRole("button", { name: "Record reconciliation for 1 selected" })).toBeInTheDocument();
    });

    it("C4: handles AUDIT_UNAVAILABLE summary failure honestly with audit reference and batchId, clears selection, and refetches", async () => {
      const user = userEvent.setup();
      let listCalls = 0;
      const adminApi: AuthApi = {
        ...fakeAuthApi(),
        me: async () => ({
          user: { publicId: "u_admin", role: "admin", name: "Admin User", email: "admin@example.test", status: "active" },
          state: "full",
          pendingSteps: [],
          nextStep: null,
        }),
      };
      renderConsole(<JobsPage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.awaitingReconciliation": () => ({
          total: 1,
          byType: [{ type: "audit.chain.seal", count: 1, externalEffect: false }],
          jobs: [{ publicId: idA, type: "audit.chain.seal" }],
          truncated: false,
          batchMax: 100,
        }),
        "jobs.admin.list": () => {
          listCalls += 1;
          return {
            items: [{ publicId: idA, type: "audit.chain.seal", state: "unknown", reconciledAt: null, attempt: 1, maxAttempts: 1, updatedAt: date }],
            nextCursor: null,
          };
        },
        "jobs.admin.reconcileMany": () => {
          throw new FakeTrpcError(503, {
            domainCode: "AUDIT_UNAVAILABLE",
            reasonCode: "JOB_RECONCILE_SUMMARY_UNRECORDED",
            safeMessage: "The jobs were processed but the batch summary could not be recorded. Refresh to see their state.",
            details: { batchId: "01JD0000000000000000000077" },
            requestId: "req_audit_fail",
          });
        },
      }, "/admin/jobs", adminApi);

      // Count-1 plurals: "Showing 1 job" and "0 of 1 job awaiting reconciliation selected".
      expect(await screen.findByText("Showing 1 job")).toBeInTheDocument();
      expect(screen.getByText("0 of 1 job awaiting reconciliation selected")).toBeInTheDocument();

      await user.click(await screen.findByRole("button", { name: "Select all 1 awaiting reconciliation" }));
      await user.click(screen.getByRole("button", { name: "Record reconciliation for 1 selected" }));
      const dialog = await screen.findByRole("dialog", { name: "Record reconciliation for 1 job?" });
      await user.type(within(dialog).getByRole("textbox", { name: /type reconciled to confirm/i }), "RECONCILED");
      const callsBefore = listCalls;
      await user.click(within(dialog).getByRole("button", { name: "Record reconciliation" }));

      expect(await screen.findByText(/The jobs were recorded as reconciled, but the summary entry was not written\./)).toBeInTheDocument();
      expect(screen.getByText("req_audit_fail")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Copy audit reference" })).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "View audit entries for this batch" })).toHaveAttribute(
        "href",
        "/admin/audit?correlationId=req_audit_fail",
      );
      expect(screen.getByText("Batch 01JD0000000000000000000077")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Record reconciliation for/ })).not.toBeInTheDocument();
      expect(listCalls).toBeGreaterThan(callsBefore);
    });

    it("C5 / L1: MaintenancePage links using awaitingReconciliation total (not status.unresolved) and omits when 0", async () => {
      const view = renderConsole(<MaintenancePage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.maintenance": () => ({ active: true, running: 0, unresolved: 5, state: "unproved" }),
        "jobs.admin.awaitingReconciliation": () => ({
          total: 2,
          byType: [{ type: "audit.chain.seal", count: 2, externalEffect: false }],
          jobs: [
            { publicId: idA, type: "audit.chain.seal" },
            { publicId: idB, type: "audit.chain.seal" },
          ],
          truncated: false,
          batchMax: 100,
        }),
        "jobs.admin.customerMaintenance": () => customerOff,
      });
      const link = await screen.findByRole("link", { name: "Review 2 jobs awaiting reconciliation" });
      expect(link).toHaveAttribute("href", "/admin/jobs?awaitingReconciliation=1");
      await expectNoAxeViolations();
      view.unmount();

      renderConsole(<MaintenancePage />, {
        "jobs.admin.scheduleAttention": () => ({ items: [] }),
        "jobs.admin.maintenance": () => ({ active: true, running: 0, unresolved: 2, state: "unproved" }),
        "jobs.admin.awaitingReconciliation": () => emptyAwaiting,
        "jobs.admin.customerMaintenance": () => customerOff,
      });
      await screen.findByRole("button", { name: "End maintenance" });
      expect(screen.queryByRole("link", { name: /awaiting reconciliation/i })).not.toBeInTheDocument();
    });
  });
});
