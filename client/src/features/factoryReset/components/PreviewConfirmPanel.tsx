/**
 * Factory reset preview and confirmation screen (B1.5, D4, D7, D7.3).
 * Displays server counts, honest placeholder wording, kept/external lists,
 * required acknowledgements (including evidence_channels_changed), and typed canonical host confirmation.
 */
import { useEffect, useRef, useState } from "react";
import {
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Field,
  formatDateTime,
  Input,
  KeyValueList,
  NAVIGATION_FOCUS_HEADING_CLASS,
  PROGRAMMATIC_FOCUS_TARGET_CLASS,
} from "@/ui";
import {
  acknowledgementCopyForPreview,
  formatRemaining,
  honestCategoryNote,
  type ConfirmInput,
  type InstallationKind,
  type PreviewView,
  type RequiredAcknowledgement,
} from "../api";

interface PreviewConfirmPanelProps {
  preview: PreviewView;
  installationKind?: InstallationKind;
  confirmPending: boolean;
  confirmRecovering?: boolean;
  confirmError: string | null;
  previewStale: boolean;
  refreshPending?: boolean;
  onConfirm: (input: ConfirmInput) => void;
  onRefreshPreview: () => void;
  onBack: () => void;
  autoFocusHeading?: boolean;
  focusNonce?: number;
}

export function PreviewConfirmPanel({
  preview,
  installationKind = "native",
  confirmPending,
  confirmRecovering = false,
  confirmError,
  previewStale,
  refreshPending = false,
  onConfirm,
  onRefreshPreview,
  onBack,
  autoFocusHeading = false,
  focusNonce = 0,
}: PreviewConfirmPanelProps) {
  const [confirmState, setConfirmState] = useState<{
    token: string;
    acks: Partial<Record<RequiredAcknowledgement, boolean>>;
    typedHost: string;
  }>({
    token: preview.previewToken,
    acks: {},
    typedHost: "",
  });
  const checkedAcks: Partial<Record<RequiredAcknowledgement, boolean>> =
    confirmState.token === preview.previewToken ? confirmState.acks : {};
  const typedHost =
    confirmState.token === preview.previewToken ? confirmState.typedHost : "";
  const [nowMs, setNowMs] = useState(() => Date.now());
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const prevPreviewTokenRef = useRef(preview.previewToken);

  useEffect(() => {
    if (autoFocusHeading) {
      headingRef.current?.focus();
    }
  }, [autoFocusHeading, focusNonce]);

  useEffect(() => {
    if (prevPreviewTokenRef.current === preview.previewToken) return;
    prevPreviewTokenRef.current = preview.previewToken;
    // If focus dropped to body (for example, the stale-preview callout's Refresh button unmounted),
    // restore focus to the preview heading so keyboard users never land on BODY.
    if (document.activeElement === null || document.activeElement === document.body) {
      headingRef.current?.focus();
    }
  }, [preview.previewToken]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (confirmError) {
      errorRef.current?.focus();
    }
  }, [confirmError]);

  const allAcksChecked = preview.requiredAcknowledgements.every((ack) => Boolean(checkedAcks[ack]));
  const hostMatches =
    typedHost.trim().length > 0 &&
    typedHost.trim().toLowerCase() === preview.confirmationHost.trim().toLowerCase();
  const expired = new Date(preview.expiresAt).getTime() <= nowMs;
  const canSubmit = allAcksChecked && hostMatches && !expired && !previewStale && !confirmPending;

  const missingAckCount = preview.requiredAcknowledgements.filter((ack) => !checkedAcks[ack]).length;
  const scheduleMissingParts: string[] = [];
  if (!confirmPending) {
    if (missingAckCount === 1) {
      scheduleMissingParts.push("complete the remaining acknowledgement");
    } else if (missingAckCount > 1) {
      scheduleMissingParts.push("complete all required acknowledgements");
    }
    if (!hostMatches) {
      scheduleMissingParts.push("type the canonical host name");
    }
    if (expired) {
      scheduleMissingParts.push("refresh the expired preview");
    } else if (previewStale) {
      scheduleMissingParts.push("refresh the stale preview");
    }
  }
  const scheduleHint =
    scheduleMissingParts.length === 0
      ? ""
      : scheduleMissingParts.length === 1
        ? `To schedule, ${scheduleMissingParts[0]}.`
        : scheduleMissingParts.length === 2
          ? `To schedule, ${scheduleMissingParts[0]} and ${scheduleMissingParts[1]}.`
          : `To schedule, ${scheduleMissingParts[0]}, ${scheduleMissingParts[1]}, and ${scheduleMissingParts[2]}.`;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    const acknowledgements: ConfirmInput["acknowledgements"] = {};
    for (const ack of preview.requiredAcknowledgements) {
      if (checkedAcks[ack]) acknowledgements[ack] = true;
    }
    onConfirm({
      previewToken: preview.previewToken,
      confirmationHost: typedHost.trim(),
      acknowledgements,
    });
  };

  const independence =
    preview.evidence.independence ?? (preview.evidence.offBoxEvidence ? "independent" : "no_channel");

  return (
    <div className="grid min-w-0 gap-4">
      <Callout
        tone="danger"
        titleAs="h2"
        titleRef={headingRef}
        titleTabIndex={-1}
        titleClassName={`inline-block ${NAVIGATION_FOCUS_HEADING_CLASS}`}
        title="Destructive action: review every count before scheduling"
      >
        Scheduling a factory reset opens a {preview.cancelWindowMinutes}-minute cancel window before any data is deleted, locks the system gate, and requires fresh administrator verification.
        Preview expires in <span className="font-semibold tabular-nums">{formatRemaining(preview.expiresAt, nowMs)}</span> ({formatDateTime(preview.expiresAt)}).
      </Callout>

      {confirmRecovering ? (
        <Callout tone="info" title="Checking whether the factory reset was scheduled" live="polite">
          Confirmation can take up to 100 seconds while evidence is sent, and a proxy may time out first. Checking the current run status automatically.
        </Callout>
      ) : null}

      {confirmError ? (
        <div
          ref={errorRef}
          tabIndex={-1}
          className={`rounded-[var(--radius-card)] ${PROGRAMMATIC_FOCUS_TARGET_CLASS}`}
        >
          <Callout tone="danger" title="Could not schedule factory reset" live="assertive">
            <p>{confirmError}</p>
            {previewStale ? (
              <div className="mt-3">
                <Button variant="secondary" size="sm" className="min-h-11 min-w-11" onClick={onRefreshPreview}>
                  Refresh preview
                </Button>
              </div>
            ) : null}
          </Callout>
        </div>
      ) : null}

      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card title="Will be removed or erased" description="Counts computed by the server for this preview.">
          <ul className="grid gap-2">
            {preview.removed.map((line) => {
              const honestNote = honestCategoryNote(line.category);
              return (
                <li
                  key={line.category}
                  className="rounded-lg border border-line bg-surface-soft px-3 py-2"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-sm font-medium text-ink">{line.label}</span>
                    <span className="text-sm font-semibold tabular-nums text-ink">
                      {line.count.toLocaleString()}
                    </span>
                  </div>
                  {honestNote ? (
                    <p className="mt-1 text-sm text-muted">{honestNote}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </Card>

        <Card title="Will be kept" description="Audit records, administrators, and core operational controls stay intact.">
          {preview.kept.length > 0 ? (
            <ul className="grid gap-2">
              {preview.kept.map((line) => (
                <li
                  key={line.category}
                  className="flex items-baseline justify-between gap-2 rounded-lg border border-line bg-surface-soft px-3 py-2"
                >
                  <span className="text-sm font-medium text-ink">{line.label}</span>
                  <span className="text-sm font-semibold tabular-nums text-ink">
                    {line.count.toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          {preview.stays.length > 0 ? (
            <div className="mt-3">
              <p className="mb-1.5 text-sm font-semibold uppercase tracking-wide text-muted">Always preserved</p>
              <ul className="grid gap-1 text-sm text-muted">
                {preview.stays.map((item) => (
                  <li key={item} className="flex items-start gap-2">
                    <span aria-hidden="true">-</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </Card>
      </div>

      {preview.options.configuration ? (
        <Card
          title="Configuration reset to shipped defaults"
          description={
            preview.mailSettingsReset
              ? "Session restrictions return to the shipped default (off). Mail settings will be cleared and must be set up again after the reset. SIEM and administrator sign-in settings stay configured."
              : "Session restrictions return to the shipped default (off). SIEM and administrator sign-in settings stay configured."
          }
        >
          {preview.resetByConfiguration.length > 0 ? (
            <ul className="grid gap-2 sm:grid-cols-2">
              {preview.resetByConfiguration.map((line) => (
                <li
                  key={line.category}
                  className="flex items-baseline justify-between gap-2 rounded-lg border border-line px-3 py-2"
                >
                  <span className="text-sm text-ink">{line.label}</span>
                  <span className="text-sm font-semibold tabular-nums text-ink">
                    {line.count.toLocaleString()}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted">
              {preview.mailSettingsReset
                ? "Storefront, branding, catalog, workflow, and mail settings will return to shipped defaults, and session restrictions return to the shipped default (off)."
                : "Storefront, branding, catalog, and workflow settings will return to shipped defaults, and session restrictions return to the shipped default (off)."}
            </p>
          )}
        </Card>
      ) : null}

      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <Card title="Administrators kept">
          <KeyValueList
            columns={2}
            items={[
              { label: "Total administrators kept", value: <span className="tabular-nums">{preview.administratorsKept.total}</span> },
              { label: "Disabled administrators", value: <span className="tabular-nums">{preview.administratorsKept.disabled}</span> },
              { label: "Trashed administrators", value: <span className="tabular-nums">{preview.administratorsKept.trashed}</span> },
              { label: "Losing sign-in access", value: <span className="tabular-nums">{preview.administratorsKept.losingAccess}</span> },
            ]}
          />
          {preview.administratorsKept.losingAccess > 0 ? (
            <div className="mt-3">
              <Callout tone="warning" title="Administrators losing access">
                {preview.administratorsKept.losingAccess} administrator account
                {preview.administratorsKept.losingAccess === 1 ? "" : "s"} will lose current sign-in access after this reset (for example if disabled or relying on reset SSO configuration).
              </Callout>
            </div>
          ) : null}
        </Card>

        <Card title="Evidence channels and backups">
          <KeyValueList
            columns={2}
            items={[
              { label: "Mail recipients", value: <span className="tabular-nums">{preview.evidence.mailRecipients}</span> },
              { label: "Other administrators notified", value: <span className="tabular-nums">{preview.evidence.otherRecipients}</span> },
              { label: "Enabled SIEM destinations", value: <span className="tabular-nums">{preview.evidence.siemDestinations}</span> },
              {
                label: "External evidence",
                value: (
                  <Badge tone={independence === "independent" ? "success" : "warning"}>
                    {independence === "independent"
                      ? "Independent"
                      : independence === "only_recent_channels"
                        ? "Recent channels only"
                        : "None configured"}
                  </Badge>
                ),
              },
              {
                label: "Recent channel changes",
                value: <span className="tabular-nums">{preview.evidence.recentChannelChanges}</span>,
              },
              {
                label: "Last verified backup",
                value: preview.lastVerifiedBackupAt ? formatDateTime(preview.lastVerifiedBackupAt) : "None recorded",
              },
            ]}
          />
          {independence === "only_recent_channels" ? (
            <div className="mt-3">
              <Callout tone="warning" title="No independent external evidence">
                The only channels outside this server were added or changed in the last 24 hours, so they do not count as independent evidence.
              </Callout>
            </div>
          ) : independence === "no_channel" ? (
            <div className="mt-3">
              <Callout tone="warning" title="No independent external evidence">
                No mail route or enabled SIEM destination is configured outside this server, so independent external evidence will not be sent for this reset.
              </Callout>
            </div>
          ) : null}
          {preview.backupsNotice ? (
            <div className="mt-3">
              <Callout
                tone={preview.options.backups || installationKind === "docker" ? "info" : "warning"}
                title={
                  installationKind === "docker"
                    ? "Local backup archives"
                    : preview.options.backups
                      ? "Backup archives listed by this portal will be deleted"
                      : "Backup archives are not deleted by this reset"
                }
              >
                {preview.backupsNotice}
              </Callout>
            </div>
          ) : null}
          <p className="mt-3 text-sm text-muted">{preview.backupRecommendation}</p>
        </Card>
      </div>

      {preview.external.length > 0 ? (
        <Card
          title="External systems not deleted by ReadyPackets"
          description="Only local reference rows are removed here. Review and clean up external systems separately if required."
        >
          <ul className="grid gap-2 sm:grid-cols-2">
            {preview.external.map((entry) => (
              <li
                key={entry.label}
                className="flex items-baseline justify-between gap-2 rounded-lg border border-line px-3 py-2"
              >
                <span className="text-sm text-ink">{entry.label}</span>
                <span className="text-sm font-semibold tabular-nums text-muted">
                  {entry.count === null ? "Not counted by this portal" : `${entry.count.toLocaleString()} local`}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <Card
        title="Confirm and schedule factory reset"
        description="Complete all required acknowledgements and type this installation's canonical host name."
      >
        {preview.mailSettingsReset && preview.mailSettingsResetNotice ? (
          <div className="mb-4">
            <Callout tone="warning" title="Mail settings will be cleared">
              {preview.mailSettingsResetNotice}
            </Callout>
          </div>
        ) : null}
        <form className="grid gap-4" onSubmit={handleSubmit}>
          {preview.requiredAcknowledgements.length > 0 ? (
            <fieldset className="grid gap-3">
              <legend className="mb-1 text-sm font-medium text-ink">Required acknowledgements</legend>
              {preview.requiredAcknowledgements.map((ack) => (
                <div key={ack} className="rounded-lg border border-line p-3">
                  <Checkbox
                    id={`factory-reset-ack-${ack}`}
                    label={acknowledgementCopyForPreview(ack, preview.evidence.independence)}
                    checked={Boolean(checkedAcks[ack])}
                    onCheckedChange={(checked) =>
                      setConfirmState((prev) => ({
                        token: preview.previewToken,
                        acks: {
                          ...(prev.token === preview.previewToken ? prev.acks : {}),
                          [ack]: checked,
                        },
                        typedHost: prev.token === preview.previewToken ? prev.typedHost : "",
                      }))
                    }
                  />
                </div>
              ))}
            </fieldset>
          ) : null}

          <Field
            label={`Type the canonical host name (${preview.confirmationHost}) to confirm`}
            id="factory-reset-confirm-host"
            hint="Comparison is case-insensitive. Fresh administrator verification is requested when you schedule."
          >
            <Input
              id="factory-reset-confirm-host"
              value={typedHost}
              onChange={(event) => {
                const nextHost = event.target.value;
                setConfirmState((prev) => ({
                  token: preview.previewToken,
                  acks: prev.token === preview.previewToken ? prev.acks : {},
                  typedHost: nextHost,
                }));
              }}
              placeholder={preview.confirmationHost}
              autoComplete="off"
              spellCheck={false}
            />
          </Field>

          {expired ? (
            <Callout tone="warning" title="Preview expired">
              This preview has expired. Generate a fresh preview before scheduling.
            </Callout>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="danger"
              aria-disabled={!canSubmit || confirmPending || undefined}
              aria-describedby={scheduleHint ? "factory-reset-schedule-hint" : undefined}
              loading={confirmPending}
            >
              Schedule factory reset
            </Button>
            <Button
              type="button"
              variant="secondary"
              loading={refreshPending}
              aria-disabled={confirmPending || refreshPending || undefined}
              onClick={() => {
                if (confirmPending || refreshPending) return;
                onRefreshPreview();
              }}
            >
              Refresh preview
            </Button>
            <Button type="button" variant="ghost" onClick={onBack} disabled={confirmPending}>
              Back to options
            </Button>
          </div>
          <p
            id="factory-reset-schedule-hint"
            className="min-h-[5rem] text-sm text-body [overflow-wrap:anywhere] sm:min-h-[2.5rem]"
          >
            {scheduleHint}
          </p>
        </form>
      </Card>
    </div>
  );
}
