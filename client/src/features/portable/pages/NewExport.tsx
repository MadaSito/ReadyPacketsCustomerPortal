import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "wouter";
import { errorMessage, safeError, useTRPCClient } from "@/lib/trpc";
import {
  Breadcrumbs,
  Button,
  Callout,
  Card,
  ErrorState,
  Field,
  Input,
  KeyValueList,
  PageHeader,
  RadioGroup,
  Skeleton,
  StepUpCancelledError,
  Textarea,
  useStepUp,
} from "@/ui";
import {
  PORTABLE_SCOPE_EXPLANATION,
  describeSelectionLimit,
  formatBytes,
  usePortableSelectionApi,
  type RecordsSelection,
  type SelectionLimitBreach,
  type SelectionPreviewResult,
  type StartExportSelection,
} from "../api";
import {
  SelectionPickers,
  buildRecordsSelection,
  createEmptyPickerSelection,
  type PickerSelectionState,
} from "../components/SelectionPickers";
import { describeReason } from "../format";

const steps = ["Choose scope", "Review and encrypt"] as const;
type PrimaryScope = "all" | "records";
type ManualScope = "customers" | "orders";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function extractSelectionTooLarge(error: unknown): string | null {
  const safe = safeError(error);
  if ((safe?.domainCode as string | undefined) !== "PORTABLE_SELECTION_TOO_LARGE") return null;
  const details = (safe as { details?: { limit?: SelectionLimitBreach["limit"]; max?: number } }).details;
  if (details?.limit && typeof details.max === "number") {
    return describeSelectionLimit({ limit: details.limit, max: details.max });
  }
  return safe?.safeMessage ?? describeReason("PORTABLE_SELECTION_TOO_LARGE");
}

export default function NewExport() {
  const client = useTRPCClient();
  const selectionApi = usePortableSelectionApi();
  const stepUp = useStepUp();
  const [, navigate] = useLocation();

  const [step, setStep] = useState(0);
  const [scope, setScope] = useState<PrimaryScope>("records");
  const [manualMode, setManualMode] = useState(false);
  const [manualScope, setManualScope] = useState<ManualScope>("customers");
  const [roots, setRoots] = useState("");
  const [pickerState, setPickerState] = useState<PickerSelectionState>(createEmptyPickerSelection);

  const [preview, setPreview] = useState<SelectionPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<unknown>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [selectionChanged, setSelectionChanged] = useState(false);

  const heading = useRef<HTMLHeadingElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const pass = useRef<HTMLInputElement>(null);
  const confirm = useRef<HTMLInputElement>(null);

  const ids = roots.trim().split(/[\s,]+/).filter(Boolean);

  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  useEffect(() => {
    if (error) {
      errorRef.current?.focus();
    }
  }, [error]);

  const loadPreview = useCallback(
    async (selection: RecordsSelection, updateExpectedCounts = false) => {
      setPreviewLoading(true);
      setPreviewError(null);
      setPreview(null);
      try {
        const result = await selectionApi.preview({ selection });
        setPreview(result);
        if (updateExpectedCounts) {
          setPickerState((prev) => ({
            customers:
              prev.customers.mode === "filter" && result.matches.customers?.token
                ? {
                    ...prev.customers,
                    expectedCount: result.matches.customers.count,
                    token: result.matches.customers.token,
                  }
                : prev.customers,
            orders:
              prev.orders.mode === "filter" && result.matches.orders?.token
                ? {
                    ...prev.orders,
                    expectedCount: result.matches.orders.count,
                    token: result.matches.orders.token,
                  }
                : prev.orders,
          }));
        }
      } catch (err) {
        setPreviewError(err);
      } finally {
        setPreviewLoading(false);
      }
    },
    [selectionApi],
  );

  function select() {
    setError(undefined);
    setSelectionChanged(false);

    if (manualMode) {
      if (
        ids.length < 1 ||
        ids.length > 100 ||
        ids.some((id) => !ULID_RE.test(id)) ||
        new Set(ids).size !== ids.length
      ) {
        setError("Enter 1 to 100 different public IDs. Separate IDs with a comma or a new line.");
        return;
      }
      setPreview(null);
      setPreviewError(null);
      setStep(1);
      return;
    }

    if (scope === "records") {
      const built = buildRecordsSelection(pickerState);
      if (!built) {
        setError("Select at least one customer or order before continuing.");
        return;
      }
      setStep(1);
      void loadPreview(built);
      return;
    }

    setPreview(null);
    setPreviewError(null);
    setStep(1);
  }

  function buildFinalSelection(): StartExportSelection | null {
    if (manualMode) {
      return manualScope === "customers"
        ? { kind: "customers", ids }
        : { kind: "orders", ids };
    }
    if (scope === "all") return { kind: "all" };
    return buildRecordsSelection(pickerState);
  }

  async function refreshPreview() {
    setError(undefined);
    setSelectionChanged(false);
    const built = buildRecordsSelection(pickerState);
    if (!built) return;
    await loadPreview(built, true);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(undefined);
    setSelectionChanged(false);
    if (busy) return;

    const selection = buildFinalSelection();
    if (!selection) {
      setError("Select at least one customer or order before starting the export.");
      return;
    }

    const passphrase = pass.current?.value ?? "";
    if (passphrase.length < 16 || passphrase.length > 512 || passphrase !== confirm.current?.value) {
      setError("Enter matching passphrases of 16 to 512 characters.");
      return;
    }
    if (pass.current) pass.current.value = "";
    if (confirm.current) confirm.current.value = "";

    setBusy(true);
    try {
      // No query/mutation cache receives the passphrase.
      const startExport = (
        client.portable.admin.startExport as unknown as {
          mutate(input: { selection: StartExportSelection; passphrase: string }): Promise<unknown>;
        }
      ).mutate;
      await stepUp.run(() => startExport({ selection, passphrase }), {
        reason: "Verify your identity before exporting business data.",
      });
      navigate("/admin/portable");
    } catch (failure) {
      if (!(failure instanceof StepUpCancelledError)) {
        const domainCode = safeError(failure)?.domainCode as string | undefined;
        if (domainCode === "PORTABLE_SELECTION_CHANGED") {
          setSelectionChanged(true);
          setError(
            errorMessage(
              failure,
              describeReason("PORTABLE_SELECTION_CHANGED") ?? "The matching records changed since your preview.",
            ),
          );
        } else if (domainCode === "PORTABLE_SELECTION_TOO_BROAD") {
          setError(
            errorMessage(
              failure,
              describeReason("PORTABLE_SELECTION_TOO_BROAD") ?? "Narrow the search and try again.",
            ),
          );
        } else {
          const tooLarge = extractSelectionTooLarge(failure);
          setError(
            tooLarge ??
              errorMessage(
                failure,
                "The export receipt is unavailable. Check export history before starting again.",
              ),
          );
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const isRecordsConfirm = !manualMode && scope === "records";
  const hasExceeded = (preview?.exceeded.length ?? 0) > 0;
  const canShowPassphrase = !isRecordsConfirm || (preview !== null && !previewLoading && !previewError && !hasExceeded);

  const scopeSummaryLabel = manualMode
    ? manualScope === "customers"
      ? "Selected customers (public IDs)"
      : "Selected orders (public IDs)"
    : scope === "all"
      ? "All available business records"
      : "Selected customers and orders";

  return (
    <div className="space-y-6">
      <PageHeader
        title="New portable export"
        description="Choose which records to include, review server-computed totals, then protect the package with a transfer passphrase."
        breadcrumbs={
          <Breadcrumbs
            items={[
              { label: "Portable transfer", href: "/admin/portable" },
              { label: "New export" },
            ]}
          />
        }
      />
      <ol aria-label="Export progress" className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
        {steps.map((label, index) => (
          <li
            key={label}
            aria-current={step === index ? "step" : undefined}
            className={step === index ? "font-semibold text-ink" : "text-muted"}
          >
            Step {index + 1} of {steps.length}: {label}
          </li>
        ))}
      </ol>
      <Card>
        <div className="space-y-5">
          <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold text-ink">
            {steps[step]}
          </h2>
          {error ? (
            <div ref={errorRef} tabIndex={-1} className="focus:outline-none">
              <Callout tone="danger" live="assertive" title="Check your export details">
                <p>{error}</p>
                {selectionChanged && isRecordsConfirm ? (
                  <div className="mt-2">
                    <Button type="button" variant="secondary" size="sm" onClick={() => void refreshPreview()}>
                      Refresh preview
                    </Button>
                  </div>
                ) : null}
              </Callout>
            </div>
          ) : null}

          {step === 0 ? (
            <div className="space-y-5">
              {manualMode ? (
                <div className="max-w-2xl space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm text-body">
                      Enter public ULIDs directly instead of using the searchable tables.
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setManualMode(false);
                        setError(undefined);
                      }}
                    >
                      Use record pickers instead
                    </Button>
                  </div>
                  <RadioGroup
                    legend="Record type"
                    variant="cards"
                    value={manualScope}
                    onValueChange={(value) => setManualScope(value as ManualScope)}
                    options={[
                      {
                        value: "customers",
                        label: "Selected customers",
                        description: PORTABLE_SCOPE_EXPLANATION.customer,
                      },
                      {
                        value: "orders",
                        label: "Selected orders",
                        description: PORTABLE_SCOPE_EXPLANATION.order,
                      },
                    ]}
                  />
                  <Field
                    label={manualScope === "customers" ? "Customer public IDs" : "Order public IDs"}
                    required
                    hint="Find a public ID on the individual customer or order record. Enter up to 100 IDs."
                  >
                    <Textarea
                      value={roots}
                      onChange={(event) => setRoots(event.target.value)}
                      maxLength={3_000}
                      rows={4}
                    />
                  </Field>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="max-w-2xl space-y-3">
                    <RadioGroup
                      legend="Export scope"
                      variant="cards"
                      value={scope}
                      onValueChange={(value) => {
                        setScope(value as PrimaryScope);
                        setError(undefined);
                      }}
                      options={[
                        {
                          value: "records",
                          label: "Pick customers and orders",
                          description:
                            "Search and select specific customers, orders, or both from paged tables.",
                        },
                        {
                          value: "all",
                          label: "All available business records",
                          description:
                            "Include all eligible customer profiles, orders and current files.",
                        },
                      ]}
                    />
                    <div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setManualMode(true);
                          setError(undefined);
                        }}
                      >
                        Enter public IDs instead
                      </Button>
                    </div>
                  </div>

                  {scope === "records" ? (
                    <SelectionPickers
                      api={selectionApi}
                      value={pickerState}
                      onChange={setPickerState}
                    />
                  ) : null}
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <Button asChild variant="secondary">
                  <Link href="/admin/portable">Cancel</Link>
                </Button>
                <Button type="button" onClick={select}>Continue</Button>
              </div>
            </div>
          ) : (
            <div className="max-w-2xl space-y-5">
              {isRecordsConfirm ? (
                previewLoading ? (
                  <Skeleton lines={5} />
                ) : previewError ? (
                  <ErrorState
                    title="Selection preview could not load"
                    error={previewError}
                    onRetry={() => {
                      const built = buildRecordsSelection(pickerState);
                      if (built) void loadPreview(built);
                    }}
                  />
                ) : preview && preview.totals ? (
                  <div className="space-y-4">
                    <KeyValueList
                      items={[
                        { label: "Scope", value: scopeSummaryLabel },
                        { label: "Customers included", value: preview.totals.customers.toLocaleString() },
                        { label: "Orders included", value: preview.totals.orders.toLocaleString() },
                        ...(preview.totals.groupAddedOrders > 0
                          ? [
                              {
                                label: "Orders added via order groups",
                                value: preview.totals.groupAddedOrders.toLocaleString(),
                              },
                            ]
                          : []),
                        { label: "File versions", value: preview.totals.fileVersions.toLocaleString() },
                        { label: "Total file size", value: formatBytes(preview.totals.fileBytes) },
                        { label: "Download expiry", value: "24 hours after the request starts" },
                      ]}
                    />
                    <Callout tone="info" title="What is included">
                      <ul className="list-disc space-y-1 pl-4 text-sm">
                        <li>{PORTABLE_SCOPE_EXPLANATION.customer}</li>
                        <li>{PORTABLE_SCOPE_EXPLANATION.order}</li>
                      </ul>
                    </Callout>
                    {hasExceeded ? (
                      <Callout tone="danger" live="assertive" title="Selection exceeds export limits">
                        <ul className="list-disc space-y-1 pl-4 text-sm">
                          {preview.exceeded.map((breach) => (
                            <li key={breach.limit}>{describeSelectionLimit(breach)}</li>
                          ))}
                        </ul>
                        <p className="mt-2 text-sm">
                          Go back and narrow your selection before entering a passphrase.
                        </p>
                      </Callout>
                    ) : null}
                  </div>
                ) : null
              ) : (
                <KeyValueList
                  items={[
                    { label: "Scope", value: scopeSummaryLabel },
                    {
                      label: "Selected records",
                      value: !manualMode ? "Complete eligible dataset" : ids.length.toLocaleString(),
                    },
                    { label: "Download expiry", value: "24 hours after the request starts" },
                  ]}
                />
              )}

              {canShowPassphrase ? (
                <form onSubmit={submit} className="space-y-5">
                  <Callout tone="warning" title="Keep the passphrase separately">
                    ReadyPackets cannot recover this passphrase. Keep this page open until encryption finishes and the export appears in history.
                  </Callout>
                  <Field
                    label="Transfer passphrase"
                    hint="Use a high-entropy passphrase of 16 to 512 characters."
                    required
                  >
                    <Input ref={pass} type="password" autoComplete="off" maxLength={512} disabled={busy} />
                  </Field>
                  <Field label="Confirm transfer passphrase" required>
                    <Input ref={confirm} type="password" autoComplete="off" maxLength={512} disabled={busy} />
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => {
                        setStep(0);
                        setError(undefined);
                        setSelectionChanged(false);
                      }}
                    >
                      Back
                    </Button>
                    <Button type="submit" loading={busy} disabled={busy}>
                      Encrypt and queue export
                    </Button>
                  </div>
                  {busy ? (
                    <p role="status" className="text-sm text-body">
                      Preparing the encrypted package. This can take several minutes.
                    </p>
                  ) : null}
                </form>
              ) : (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() => {
                      setStep(0);
                      setError(undefined);
                      setSelectionChanged(false);
                    }}
                  >
                    Back
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </Card>
    </div>
  );
}
