import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, FileCheck2, ShieldAlert } from "lucide-react";
import { errorMessage, useTRPC } from "@/lib/trpc";
import {
  Badge,
  Button,
  Callout,
  Card,
  DateTime,
  EmptyState,
  ErrorState,
  Field,
  FileDropzone,
  Input,
  KeyValueList,
  Skeleton,
  StepUpCancelledError,
  useStepUp,
  useToast,
} from "@/ui";
import {
  CONFIG_REJECT_REASON_LABELS,
  CONFIG_SKIP_REASON_LABELS,
  useConfigTransferApi,
  type ConfigCategory,
  type ConfigCategoriesResult,
  type ConfigImportPreviewResult,
  type ConfigTransferApi,
} from "../api";

const MIN_PASSPHRASE = 16;
const MAX_PASSPHRASE = 512;
const MAX_UPLOAD_BYTES = 512 * 1024;

const CHANGE_LABEL = {
  add: "Add",
  modify: "Change",
  unchanged: "Unchanged",
} as const;

export function ConfigurationTransferTab({ apiOverride }: { apiOverride?: ConfigTransferApi }) {
  const defaultApi = useConfigTransferApi();
  const api = apiOverride ?? defaultApi;

  const categoriesQuery = useQuery({
    queryKey: ["platform", "admin", "config", "categories"],
    queryFn: () => api.categories(),
  });

  if (categoriesQuery.isPending) {
    return <Skeleton lines={6} />;
  }

  if (categoriesQuery.error || !categoriesQuery.data) {
    return (
      <ErrorState
        title="Configuration categories could not load"
        error={categoriesQuery.error}
        onRetry={() => void categoriesQuery.refetch()}
      />
    );
  }

  const catalog = categoriesQuery.data;

  return (
    <div className="space-y-6">
      <Callout tone="info" title="Encrypted configuration transfer">
        Configuration files are encrypted with a passphrase of 16 to 512 characters. Secrets and server-specific environment settings are never exported.
      </Callout>

      {catalog.notCarried.length > 0 ? (
        <Card
          title="What this file does not carry"
          description="These items are managed separately and are never included in a configuration export."
        >
          <ul className="list-disc space-y-1 pl-5 text-sm text-body">
            {catalog.notCarried.map((item) => (
              <li key={item} className="[overflow-wrap:anywhere]">{item}</li>
            ))}
          </ul>
        </Card>
      ) : null}

      <div className="grid gap-6 xl:grid-cols-2">
        <ConfigExportCard api={api} catalog={catalog} />
        <ConfigImportCard api={api} />
      </div>
    </div>
  );
}

function ConfigExportCard({ api, catalog }: { api: ConfigTransferApi; catalog: ConfigCategoriesResult }) {
  const stepUp = useStepUp();
  const toast = useToast();
  const [selected, setSelected] = useState<Set<ConfigCategory>>(
    () => new Set(catalog.categories.filter((c) => c.defaultSelected).map((c) => c.key)),
  );
  const [announcement, setAnnouncement] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [download, setDownload] = useState<{
    url: string;
    fileName: string;
    counts: { settings: number; skipped: number; reenter: number };
  } | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    if (download) URL.revokeObjectURL(download.url);
  }, [download]);

  function setErrorAndFocus(message: string) {
    setError(message);
    queueMicrotask(() => errorRef.current?.focus());
  }

  function toggleCategory(key: ConfigCategory, label: string, checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      setAnnouncement(`${label} ${checked ? "selected" : "deselected"}. ${next.size} ${next.size === 1 ? "category" : "categories"} selected.`);
      return next;
    });
  }

  function selectDefaults() {
    const next = new Set(catalog.categories.filter((c) => c.defaultSelected).map((c) => c.key));
    setSelected(next);
    setAnnouncement(`Default categories selected (${next.size} selected).`);
  }

  function clearAll() {
    setSelected(new Set());
    setAnnouncement("All configuration categories cleared.");
  }

  async function handleExport(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    const categories = catalog.categories.filter((c) => selected.has(c.key)).map((c) => c.key);
    if (categories.length === 0) {
      setErrorAndFocus("Select at least one category to export.");
      return;
    }

    const passphrase = passRef.current?.value ?? "";
    const confirm = confirmRef.current?.value ?? "";
    if (passphrase.length < MIN_PASSPHRASE || passphrase.length > MAX_PASSPHRASE) {
      setErrorAndFocus(`Enter a passphrase of ${MIN_PASSPHRASE} to ${MAX_PASSPHRASE} characters.`);
      return;
    }
    if (passphrase !== confirm) {
      setErrorAndFocus("The passphrases do not match.");
      return;
    }

    if (passRef.current) passRef.current.value = "";
    if (confirmRef.current) confirmRef.current.value = "";

    setBusy(true);
    try {
      const result = await stepUp.run(
        () => api.exportConfig({ categories, passphrase }),
        { reason: "Verify your identity before exporting platform configuration." },
      );
      if (download) URL.revokeObjectURL(download.url);
      const url = URL.createObjectURL(new Blob([result.document], { type: "application/json" }));
      setDownload({ url, fileName: result.fileName, counts: result.counts });
      toast.show({ tone: "success", title: "Configuration exported" });
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) {
        setErrorAndFocus(errorMessage(err, "The configuration could not be exported."));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Export configuration"
      description="Choose which categories to include, then protect the file with a passphrase."
    >
      <form onSubmit={handleExport} noValidate className="space-y-5">
        {error ? (
          <div ref={errorRef} tabIndex={-1} className="outline-none">
            <Callout tone="danger" live="assertive" title="Check your export details">
              {error}
            </Callout>
          </div>
        ) : null}

        <fieldset className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <legend className="text-sm font-semibold text-ink">Categories to export</legend>
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={selectDefaults}>
                Select defaults
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={clearAll}>
                Clear all
              </Button>
            </div>
          </div>

          <p role="status" aria-live="polite" className="text-xs text-muted">
            {announcement || `${selected.size} of ${catalog.categories.length} categories selected.`}
          </p>

          <ul className="divide-y divide-line rounded-[var(--radius-control)] border border-line">
            {catalog.categories.map((cat) => {
              const id = `cfg-export-cat-${cat.key}`;
              const checked = selected.has(cat.key);
              return (
                <li key={cat.key} className="flex min-w-0 items-start gap-3 p-3">
                  <span className="inline-flex size-6 shrink-0 items-center justify-center pt-0.5">
                    <input
                      id={id}
                      type="checkbox"
                      className="size-4 accent-[var(--color-action)]"
                      checked={checked}
                      disabled={busy}
                      onChange={(e) => toggleCategory(cat.key, cat.label, e.target.checked)}
                    />
                  </span>
                  <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                    <span className="block text-sm font-medium text-ink [overflow-wrap:anywhere]">
                      {cat.label}
                    </span>
                    <span className="block text-xs text-muted">
                      {cat.settingCount} {cat.settingCount === 1 ? "setting" : "settings"}
                      {!cat.defaultSelected ? " · Unticked by default" : ""}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </fieldset>

        {catalog.reenter.length > 0 ? (
          <div className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm">
            <p className="font-medium text-ink">Secrets must be re-entered on the destination</p>
            <p className="mt-1 text-xs text-muted">
              These secrets are never included in configuration exports:
            </p>
            <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-body">
              {catalog.reenter.map((item) => (
                <li key={item.key} className="[overflow-wrap:anywhere]">{item.label}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Export passphrase"
            hint={`Required. ${MIN_PASSPHRASE} to ${MAX_PASSPHRASE} characters.`}
            required
          >
            <Input
              ref={passRef}
              type="password"
              autoComplete="new-password"
              maxLength={MAX_PASSPHRASE}
              disabled={busy}
            />
          </Field>
          <Field label="Confirm export passphrase" required>
            <Input
              ref={confirmRef}
              type="password"
              autoComplete="new-password"
              maxLength={MAX_PASSPHRASE}
              disabled={busy}
            />
          </Field>
        </div>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {download ? (
            <Button
              asChild
              variant="secondary"
              leadingIcon={<Download aria-hidden="true" className="size-4" />}
            >
              <a href={download.url} download={download.fileName}>
                Download {download.fileName} ({download.counts.settings} settings, {download.counts.skipped} skipped)
              </a>
            </Button>
          ) : <span />}
          <Button type="submit" loading={busy} disabled={busy}>
            Encrypt and export
          </Button>
        </div>
      </form>
    </Card>
  );
}

function ConfigImportCard({ api }: { api: ConfigTransferApi }) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();

  const [doc, setDoc] = useState<{ name: string; text: string } | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [preview, setPreview] = useState<ConfigImportPreviewResult | null>(null);
  const [selectedCategories, setSelectedCategories] = useState<Set<ConfigCategory>>(new Set());
  const [confirmedCritical, setConfirmedCritical] = useState<Set<string>>(new Set());
  const [announcement, setAnnouncement] = useState("");
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  function setErrorAndFocus(message: string) {
    setError(message);
    queueMicrotask(() => errorRef.current?.focus());
  }

  async function chooseFile(files: File[]) {
    const file = files[0];
    setPreview(null);
    setSelectedCategories(new Set());
    setConfirmedCritical(new Set());
    setError(null);
    if (!file) {
      setDoc(null);
      return;
    }
    setDoc({ name: file.name, text: await file.text() });
  }

  async function handlePreview(event: FormEvent) {
    event.preventDefault();
    if (previewBusy || applyBusy) return;
    setError(null);

    if (!doc) {
      setErrorAndFocus("Choose a configuration file to preview.");
      return;
    }
    if (passphrase.length < MIN_PASSPHRASE || passphrase.length > MAX_PASSPHRASE) {
      setErrorAndFocus(`Enter the file passphrase (${MIN_PASSPHRASE} to ${MAX_PASSPHRASE} characters).`);
      return;
    }

    setPreviewBusy(true);
    try {
      const result = await stepUp.run(
        () => api.importPreview({ document: doc.text, passphrase }),
        { reason: "Verify your identity before decrypting and previewing a configuration file." },
      );
      setPreview(result);
      const defaults = new Set(result.categories.filter((c) => c.defaultSelected).map((c) => c.key));
      setSelectedCategories(defaults);
      setConfirmedCritical(new Set());
      setAnnouncement(`Preview ready. ${result.counts.add + result.counts.modify} changes found across ${result.categories.length} categories.`);
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) {
        setPreview(null);
        setErrorAndFocus(errorMessage(err, "The configuration file could not be previewed."));
      }
    } finally {
      setPreviewBusy(false);
    }
  }

  const categoryLabels = useMemo(() => {
    const map = new Map<ConfigCategory, string>();
    if (preview) {
      for (const cat of preview.categories) map.set(cat.key, cat.label);
    }
    return map;
  }, [preview]);

  const activeChanges = useMemo(() => {
    if (!preview) return [];
    return preview.changes.filter((c) => selectedCategories.has(c.category) && c.change !== "unchanged");
  }, [preview, selectedCategories]);

  const accessCriticalChanges = useMemo(
    () => activeChanges.filter((c) => c.accessCritical),
    [activeChanges],
  );

  const allCriticalConfirmed = accessCriticalChanges.every((c) => confirmedCritical.has(c.key));

  function toggleImportCategory(key: ConfigCategory, label: string, checked: boolean) {
    setSelectedCategories((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      setAnnouncement(`${label} ${checked ? "included" : "excluded"} in import. ${next.size} ${next.size === 1 ? "category" : "categories"} selected.`);
      return next;
    });
    setConfirmedCritical(new Set());
  }

  function toggleCriticalConfirmation(key: string, label: string, checked: boolean) {
    setConfirmedCritical((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      setAnnouncement(`${label} ${checked ? "confirmed" : "unconfirmed"}.`);
      return next;
    });
  }

  async function handleApply() {
    if (!doc || !preview || applyBusy) return;
    setError(null);

    const categories = preview.categories.filter((c) => selectedCategories.has(c.key)).map((c) => c.key);
    if (categories.length === 0) {
      setErrorAndFocus("Select at least one category to apply.");
      return;
    }
    if (!allCriticalConfirmed) {
      setErrorAndFocus("Confirm every access-critical setting before applying.");
      return;
    }

    setApplyBusy(true);
    try {
      const result = await stepUp.run(
        () =>
          api.importApply({
            document: doc.text,
            passphrase,
            expectedPreviewDigest: preview.digest,
            categories,
            confirmAccessCritical: accessCriticalChanges.map((c) => c.key),
          }),
        { reason: "Verify your identity before applying platform configuration." },
      );
      toast.show({
        tone: "success",
        title: `Applied ${result.applied} ${result.applied === 1 ? "setting" : "settings"}`,
      });
      setPreview(null);
      setDoc(null);
      setPassphrase("");
      setSelectedCategories(new Set());
      setConfirmedCritical(new Set());
      await queryClient.invalidateQueries({ queryKey: trpc.platform.admin.settings.list.queryKey() });
    } catch (err) {
      if (!(err instanceof StepUpCancelledError)) {
        setErrorAndFocus(errorMessage(err, "The configuration was not imported."));
      }
    } finally {
      setApplyBusy(false);
    }
  }

  return (
    <Card
      title="Import configuration"
      description="Nothing changes until you preview the file, pick categories, and apply."
    >
      <div className="space-y-5">
        {error ? (
          <div ref={errorRef} tabIndex={-1} className="outline-none">
            <Callout tone="danger" live="assertive" title="Import needs attention">
              {error}
            </Callout>
          </div>
        ) : null}

        <form onSubmit={handlePreview} noValidate className="space-y-4">
          <FileDropzone
            onFiles={(files) => void chooseFile(files)}
            accept="application/json,.json"
            maxSize={MAX_UPLOAD_BYTES}
            disabled={previewBusy || applyBusy}
            label="Choose a configuration file"
            hint={doc ? `Selected: ${doc.name}` : "Encrypted ReadyPackets configuration JSON file."}
          />

          <Field
            label="Import passphrase"
            hint={`Required. ${MIN_PASSPHRASE} to ${MAX_PASSPHRASE} characters.`}
            required
          >
            <Input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="off"
              maxLength={MAX_PASSPHRASE}
              disabled={previewBusy || applyBusy}
            />
          </Field>

          <div className="flex justify-end">
            <Button
              type="submit"
              variant="secondary"
              disabled={!doc || previewBusy || applyBusy}
              loading={previewBusy}
            >
              Preview changes
            </Button>
          </div>
        </form>

        <p role="status" aria-live="polite" className="sr-only">
          {announcement}
        </p>

        {preview ? (
          <div className="space-y-5 border-t border-line pt-5">
            <KeyValueList
              columns={3}
              items={[
                { label: "Format", value: `Version ${preview.formatVersion}` },
                { label: "Source release", value: preview.sourceRelease },
                { label: "Exported", value: <DateTime value={preview.exportedAt} /> },
                { label: "To add", value: preview.counts.add.toLocaleString() },
                { label: "To change", value: preview.counts.modify.toLocaleString() },
                { label: "Unchanged", value: preview.counts.unchanged.toLocaleString() },
                { label: "Rejected", value: preview.counts.rejected.toLocaleString() },
              ]}
            />

            <fieldset className="space-y-2">
              <legend className="text-sm font-semibold text-ink">Categories to apply</legend>
              <ul className="divide-y divide-line rounded-[var(--radius-control)] border border-line">
                {preview.categories.map((cat) => {
                  const id = `cfg-import-cat-${cat.key}`;
                  return (
                    <li key={cat.key} className="flex min-w-0 items-start gap-3 p-3">
                      <span className="inline-flex size-6 shrink-0 items-center justify-center pt-0.5">
                        <input
                          id={id}
                          type="checkbox"
                          className="size-4 accent-[var(--color-action)]"
                          checked={selectedCategories.has(cat.key)}
                          disabled={applyBusy}
                          onChange={(e) => toggleImportCategory(cat.key, cat.label, e.target.checked)}
                        />
                      </span>
                      <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                        <span className="block text-sm font-medium text-ink [overflow-wrap:anywhere]">
                          {cat.label}
                        </span>
                        <span className="block text-xs text-muted">
                          {cat.changes} {cat.changes === 1 ? "change" : "changes"}
                          {!cat.defaultSelected ? " · Unticked by default" : ""}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </fieldset>

            {activeChanges.length === 0 ? (
              <EmptyState
                headingLevel={3}
                icon={FileCheck2}
                title="No changes in selected categories"
                description="Select a category with pending changes, or verify that this file differs from the current installation."
              />
            ) : (
              <div className="overflow-x-auto rounded-[var(--radius-card)] border border-line">
                <table className="block w-full border-collapse text-left text-sm md:table">
                  <caption className="sr-only">Preview of configuration changes</caption>
                  <thead className="hidden border-b border-line bg-surface-soft text-xs font-semibold uppercase tracking-wide text-muted md:table-header-group">
                    <tr className="md:table-row">
                      <th scope="col" className="px-3 py-2">Setting</th>
                      <th scope="col" className="px-3 py-2">Category</th>
                      <th scope="col" className="px-3 py-2">Old → New</th>
                      <th scope="col" className="px-3 py-2">Status</th>
                    </tr>
                  </thead>
                  <tbody className="block divide-y divide-line md:table-row-group">
                    {activeChanges.map((item) => (
                      <tr key={item.key} className="block space-y-2 p-3 md:table-row md:space-y-0 md:p-0">
                        <td className="block align-top md:table-cell md:px-3 py-2">
                          <span className="block font-medium text-ink [overflow-wrap:anywhere]">{item.label}</span>
                          <span className="block font-mono text-xs text-muted [overflow-wrap:anywhere]">{item.key}</span>
                          {item.consequence ? (
                            <span className="mt-1 block text-xs text-body [overflow-wrap:anywhere]">{item.consequence}</span>
                          ) : null}
                        </td>
                        <td className="block align-top text-xs text-body md:table-cell md:px-3 md:py-2">
                          <span className="mr-1 font-medium text-muted md:hidden">Category:</span>
                          {categoryLabels.get(item.category) ?? item.category}
                        </td>
                        <td className="block align-top md:table-cell md:px-3 md:py-2">
                          <div className="space-y-1 font-mono text-xs [overflow-wrap:anywhere]">
                            <p className="text-muted">
                              <span className="font-sans font-medium">From: </span>
                              {item.from ?? "Not set"}
                            </p>
                            <p className="text-ink">
                              <span className="font-sans font-medium">To: </span>
                              {item.to}
                            </p>
                            {item.truncated ? (
                              <Badge tone="neutral">Truncated</Badge>
                            ) : null}
                          </div>
                        </td>
                        <td className="block align-top md:table-cell md:px-3 md:py-2">
                          <div className="flex flex-wrap gap-1.5">
                            <Badge tone="info">{CHANGE_LABEL[item.change]}</Badge>
                            {item.accessCritical ? <Badge tone="warning">Access-critical</Badge> : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {preview.rejected.length > 0 ? (
              <div className="rounded-[var(--radius-control)] border border-danger/40 bg-danger/5 p-3 text-sm">
                <p className="font-semibold text-ink">Rejected entries ({preview.rejected.length})</p>
                <p className="mt-1 text-xs text-muted">
                  Rejections in selected categories block applying this file.
                </p>
                <ul className="mt-2 space-y-1 text-xs">
                  {preview.rejected.map((r) => (
                    <li key={`${r.key}-${r.reason}`} className="[overflow-wrap:anywhere]">
                      <code className="font-mono text-ink">{r.key}</code>: {CONFIG_REJECT_REASON_LABELS[r.reason]}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {preview.skipped.length > 0 ? (
              <div className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm">
                <p className="font-semibold text-ink">Skipped settings ({preview.skipped.length})</p>
                <ul className="mt-2 space-y-1 text-xs text-body">
                  {preview.skipped.map((s) => (
                    <li key={`${s.key}-${s.reason}`} className="[overflow-wrap:anywhere]">
                      {s.label ? (
                        <>
                          <span className="font-medium text-ink">{s.label}</span> ({s.key})
                        </>
                      ) : (
                        <code className="font-mono text-ink">{s.key}</code>
                      )}
                      : {CONFIG_SKIP_REASON_LABELS[s.reason]}
                      {s.capability ? ` (${s.capability})` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {preview.reenter.length > 0 ? (
              <div className="rounded-[var(--radius-control)] border border-line bg-surface-soft p-3 text-sm">
                <p className="font-semibold text-ink">Re-enter manually after import ({preview.reenter.length})</p>
                <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-body">
                  {preview.reenter.map((item) => (
                    <li key={item.key} className="[overflow-wrap:anywhere]">{item.label}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {accessCriticalChanges.length > 0 ? (
              <fieldset className="space-y-3 rounded-[var(--radius-control)] border border-warning bg-warning/10 p-4">
                <legend className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <ShieldAlert aria-hidden="true" className="size-4 shrink-0" />
                  Confirm access-critical settings
                </legend>
                <p className="text-xs text-body">
                  These settings affect sign-in and session access and can lock accounts out. Confirm each setting before applying:
                </p>
                {preview.accessCritical.emailCodeAccounts > 0 ? (
                  <p className="text-xs font-medium text-ink">
                    {preview.accessCritical.emailCodeAccounts.toLocaleString()}{" "}
                    {preview.accessCritical.emailCodeAccounts === 1 ? "account currently signs" : "accounts currently sign"} in with e-mail verification codes.
                  </p>
                ) : null}
                <ul className="space-y-2">
                  {accessCriticalChanges.map((item) => {
                    const id = `cfg-confirm-critical-${item.key}`;
                    return (
                      <li key={item.key} className="rounded-[var(--radius-control)] border border-line bg-surface p-3">
                        <label htmlFor={id} className="flex min-w-0 cursor-pointer items-start gap-3">
                          <span className="inline-flex size-6 shrink-0 items-center justify-center pt-0.5">
                            <input
                              id={id}
                              type="checkbox"
                              className="size-4 accent-[var(--color-action)]"
                              checked={confirmedCritical.has(item.key)}
                              disabled={applyBusy}
                              onChange={(e) => toggleCriticalConfirmation(item.key, item.label, e.target.checked)}
                            />
                          </span>
                          <span className="min-w-0 flex-1 text-xs">
                            <span className="block text-sm font-medium text-ink [overflow-wrap:anywhere]">
                              Confirm change to {item.label}
                            </span>
                            <span className="block font-mono text-muted [overflow-wrap:anywhere]">
                              {item.key}: {item.from ?? "Not set"} → {item.to}
                            </span>
                            {item.consequence ? (
                              <span className="mt-1 block text-xs text-body [overflow-wrap:anywhere]">
                                {item.consequence}
                              </span>
                            ) : null}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </fieldset>
            ) : null}

            <div className="flex justify-end">
              <Button
                type="button"
                disabled={activeChanges.length === 0 || !allCriticalConfirmed || applyBusy}
                loading={applyBusy}
                onClick={() => void handleApply()}
              >
                Apply selected categories
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Card>
  );
}
