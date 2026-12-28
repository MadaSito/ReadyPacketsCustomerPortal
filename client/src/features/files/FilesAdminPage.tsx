import { useState, type FormEvent, type KeyboardEvent } from "react";
import { FolderLock, ShieldAlert, X } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FilesModule, SupportedUploadLimits, UploadPolicy } from "@server/modules/files/index";
import type { AudioRules, DocumentEditingRules, FileRules } from "@server/modules/files/settings";
import { errorMessage, useTRPC } from "@/lib/trpc";
import {
  Badge, Button, Callout, Card, Checkbox, ErrorState, Field, Input, KeyValueList, PageHeader,
  Skeleton, StepUpCancelledError, useStepUp, useToast,
} from "@/ui";
import { formatBytes } from "./format";

const mebibyte = 1024 * 1024;
const CUSTOM_EXTENSION_PATTERN = /^[a-z0-9]{1,16}$/;
const DEFAULT_MAX_CUSTOM_EXTENSIONS = 200;
const DEFAULT_ARCHIVE_EXTENSIONS = ["7z", "bz2", "gz", "rar", "tar", "tgz", "xz", "zip", "zst"];
type Overview = Awaited<ReturnType<FilesModule["adminOverview"]>>;
type EditorSupported = Pick<UploadPolicy, "maxFileBytes" | "maxRequestBytes" | "maxFiles"> & {
  extensions: FileRules["extensions"];
  maxCustomExtensions?: SupportedUploadLimits["maxCustomExtensions"];
  deniedExtensions?: SupportedUploadLimits["deniedExtensions"];
  archiveExtensions?: SupportedUploadLimits["archiveExtensions"];
};
const formatLabels: Record<FileRules["extensions"][number], string> = {
  pdf: "PDF document",
  png: "PNG image",
  jpg: "JPEG image",
  wav: "WAV audio",
  webm: "WebM audio or video",
  mp4: "MP4 audio or video",
  m4a: "M4A audio",
  ogg: "Ogg audio or video",
  docx: "Word document",
  mp3: "MP3 audio",
  aac: "AAC audio",
  caf: "CAF audio",
};

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function FileRulesEditor({ initial, supported, onSave, busy }: {
  initial: FileRules; supported: EditorSupported; busy: boolean; onSave: (rules: FileRules) => Promise<void>;
}) {
  const initialCustom = initial.customExtensions ?? [];
  const maxCustom = supported.maxCustomExtensions ?? DEFAULT_MAX_CUSTOM_EXTENSIONS;
  const deniedList = supported.deniedExtensions ?? [];
  const deniedSet = new Set(deniedList);
  const archiveSet = new Set(supported.archiveExtensions ?? DEFAULT_ARCHIVE_EXTENSIONS);
  const builtInSet = new Set<string>(supported.extensions);

  const [extensions, setExtensions] = useState(initial.extensions);
  const [customExtensions, setCustomExtensions] = useState<string[]>(initialCustom);
  const [draftExtension, setDraftExtension] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const [fileLimit, setFileLimit] = useState(String(initial.maxFileBytes / mebibyte));
  const [requestLimit, setRequestLimit] = useState(String(initial.maxRequestBytes / mebibyte));
  const [count, setCount] = useState(String(initial.maxFiles));
  const [retention, setRetention] = useState(String(initial.retentionDays));
  const [error, setError] = useState<string | null>(null);

  const enabledArchives = customExtensions.filter((ext) => archiveSet.has(ext));
  const dirty = initial.extensions.length !== extensions.length || !initial.extensions.every((ext) => extensions.includes(ext)) ||
    !sameList(initialCustom, customExtensions) ||
    Number(fileLimit) * mebibyte !== initial.maxFileBytes || Number(requestLimit) * mebibyte !== initial.maxRequestBytes ||
    Number(count) !== initial.maxFiles || Number(retention) !== initial.retentionDays;

  function addCustomExtensions() {
    setCustomError(null);
    const tokens = draftExtension
      .split(/[\s,;]+/u)
      .map((item) => item.trim().toLowerCase().replace(/^\.+/u, ""))
      .filter(Boolean);
    if (!tokens.length) {
      setCustomError("Enter one or more extensions such as csv, xlsx, or dwg.");
      return;
    }
    const next = [...customExtensions];
    for (const ext of tokens) {
      if (!CUSTOM_EXTENSION_PATTERN.test(ext)) {
        setCustomError(`".${ext}" is invalid. Use 1 to 16 lowercase letters or digits without a dot.`);
        return;
      }
      if (builtInSet.has(ext)) {
        setCustomError(`".${ext}" is a built-in format. Enable it using the checkboxes above.`);
        return;
      }
      if (deniedSet.has(ext)) {
        setCustomError(`".${ext}" is blocked by server policy and cannot be added.`);
        return;
      }
      if (next.includes(ext)) continue;
      if (next.length >= maxCustom) {
        setCustomError(`You can add at most ${maxCustom} custom extensions.`);
        return;
      }
      next.push(ext);
    }
    setCustomExtensions(next);
    setDraftExtension("");
  }

  function handleDraftKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      addCustomExtensions();
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const parsed: FileRules = {
      extensions: supported.extensions.filter((ext) => extensions.includes(ext)),
      customExtensions,
      maxFileBytes: Math.round(Number(fileLimit) * mebibyte),
      maxRequestBytes: Math.round(Number(requestLimit) * mebibyte),
      maxFiles: Number(count),
      retentionDays: Number(retention),
    };
    if (!Number.isSafeInteger(parsed.maxFileBytes) || parsed.maxFileBytes < 1024 || parsed.maxFileBytes > supported.maxFileBytes ||
        !Number.isSafeInteger(parsed.maxRequestBytes) || parsed.maxRequestBytes < 4096 || parsed.maxRequestBytes > supported.maxRequestBytes ||
        parsed.maxRequestBytes < parsed.maxFileBytes + 1024 ||
        !Number.isInteger(parsed.maxFiles) || parsed.maxFiles < 1 || parsed.maxFiles > supported.maxFiles ||
        !Number.isInteger(parsed.retentionDays) || parsed.retentionDays < 1 || parsed.retentionDays > 90) {
      setError("Check each limit. The request must allow at least 1 KiB more than a single file.");
      return;
    }
    try {
      await onSave(parsed);
    } catch (cause) {
      if (!(cause instanceof StepUpCancelledError)) setError(errorMessage(cause, "The change could not be confirmed."));
    }
  }

  return (
    <form noValidate onSubmit={(event) => { void submit(event); }} className="grid min-w-0 gap-5">
      <fieldset className="min-w-0 space-y-3" disabled={busy}>
        <legend className="font-semibold text-ink">Allowed formats</legend>
        <p className="text-sm text-body">Uncheck a format to block new uploads of it. Existing files are not changed.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          {supported.extensions.map((ext) => <Checkbox key={ext} label={formatLabels[ext]} checked={extensions.includes(ext)}
            onCheckedChange={(checked) => setExtensions((previous) => checked ? [...previous, ext] : previous.filter((value) => value !== ext))} />)}
        </div>
      </fieldset>
      <fieldset className="min-w-0 space-y-3 border-t border-border pt-4" disabled={busy}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <legend className="font-semibold text-ink">Custom document extensions</legend>
          <Badge tone="neutral">{customExtensions.length} / {maxCustom}</Badge>
        </div>
        <p className="text-sm text-body">
          Custom extensions apply to document uploads only (never audio). They are stored as opaque downloads with forced
          attachment headers. The portal checks the start of each file and refuses files that begin as a program, script,
          web page, SVG, or XML; this is not a virus scan, and OLE/ZIP containers and archive contents are not inspected.
          Server-blocked extensions cannot be added.
        </p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <div className="min-w-0 flex-1">
            <Field label="Add custom extension" hint="Letters and digits only, e.g. csv, xlsx, dwg. Separate multiple with commas or spaces.">
              <Input
                value={draftExtension}
                onChange={(event) => { setDraftExtension(event.target.value); setCustomError(null); }}
                onKeyDown={handleDraftKeyDown}
                placeholder="csv, xlsx, txt"
                disabled={busy || customExtensions.length >= maxCustom}
              />
            </Field>
          </div>
          <Button type="button" variant="secondary" onClick={addCustomExtensions} disabled={busy || customExtensions.length >= maxCustom}>
            Add extension
          </Button>
        </div>
        {customError ? <Callout tone="danger" title="Check custom extension" live="assertive">{customError}</Callout> : null}
        {customExtensions.length ? (
          <ul className="flex flex-wrap gap-2" aria-label="Enabled custom document extensions">
            {customExtensions.map((ext) => (
              <li key={ext} className="inline-flex items-center gap-1 rounded-full border border-border bg-surface-subtle pl-3 pr-0 text-sm text-ink">
                <span className="font-mono">.{ext}</span>
                <button
                  type="button"
                  onClick={() => setCustomExtensions((previous) => previous.filter((value) => value !== ext))}
                  aria-label={`Remove .${ext}`}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-muted hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  disabled={busy}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">No custom extensions configured.</p>
        )}
        {enabledArchives.length ? (
          <Callout tone="warning" title="Archive extensions enabled">
            Archive formats ({enabledArchives.map((ext) => `.${ext}`).join(", ")}) are stored as opaque downloads without inspecting files inside the archive. Review archive uploads carefully before opening them.
          </Callout>
        ) : null}
        {deniedList.length ? (
          <details className="rounded-[var(--radius-control)] border border-border bg-surface-subtle px-3 py-2 text-sm text-body">
            <summary className="cursor-pointer font-medium text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
              Always blocked extensions ({deniedList.length})
            </summary>
            <p className="mt-2 break-words font-mono text-xs leading-relaxed text-muted">
              {deniedList.map((ext) => `.${ext}`).join(", ")}
            </p>
          </details>
        ) : null}
      </fieldset>
      {!extensions.length && !customExtensions.length ? <Callout tone="warning" title="Uploads will be paused">No formats are selected.</Callout> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Maximum size per file (MiB)" hint={`Up to ${formatBytes(supported.maxFileBytes)}.`} required>
          <Input type="number" inputMode="decimal" min={1024 / mebibyte} max={supported.maxFileBytes / mebibyte} step="any"
            value={fileLimit} onChange={(event) => setFileLimit(event.target.value)} disabled={busy} />
        </Field>
        <Field label="Maximum request size (MiB)" hint={`Includes multipart overhead; up to ${formatBytes(supported.maxRequestBytes)}.`} required>
          <Input type="number" inputMode="decimal" min={4096 / mebibyte} max={supported.maxRequestBytes / mebibyte} step="any"
            value={requestLimit} onChange={(event) => setRequestLimit(event.target.value)} disabled={busy} />
        </Field>
        <Field label="Files per upload" hint={`Between 1 and ${supported.maxFiles}.`} required>
          <Input type="number" inputMode="numeric" min={1} max={supported.maxFiles} step={1} value={count}
            onChange={(event) => setCount(event.target.value)} disabled={busy} />
        </Field>
        <Field label="Trash retention (days)" hint="Applies to future removals. Between 1 and 90 days." required>
          <Input type="number" inputMode="numeric" min={1} max={90} step={1} value={retention}
            onChange={(event) => setRetention(event.target.value)} disabled={busy} />
        </Field>
      </div>
      {error ? <Callout tone="danger" title="Check file rules" live="assertive">{error}</Callout> : null}
      <div><Button type="submit" disabled={!dirty} loading={busy}>Save file rules</Button></div>
    </form>
  );
}

function AudioRulesEditor({ initial, busy, version, onSave }: {
  initial: AudioRules; busy: boolean; version: string | null; onSave: (value: AudioRules) => Promise<void>;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [minutes, setMinutes] = useState(String(initial.maxMinutes));
  const [bitrate, setBitrate] = useState(String(initial.bitrateKbps));
  const [notice, setNotice] = useState<string | null>(null);
  const changed = enabled !== initial.enabled || Number(minutes) !== initial.maxMinutes || Number(bitrate) !== initial.bitrateKbps;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setNotice(null);
    const value = { enabled, maxMinutes: Number(minutes), bitrateKbps: Number(bitrate), keepOriginal: true as const };
    if (!Number.isInteger(value.maxMinutes) || value.maxMinutes < 1 || value.maxMinutes > 120 ||
      !Number.isInteger(value.bitrateKbps) || value.bitrateKbps < 24 || value.bitrateKbps > 256) {
      setNotice("Enter whole numbers within the given duration and bitrate limits.");
      return;
    }
    try { await onSave(value); }
    catch (error) { if (!(error instanceof StepUpCancelledError)) setNotice(errorMessage(error, "Audio settings could not be saved.")); }
  }
  return <form className="grid min-w-0 gap-4" onSubmit={(event) => { void submit(event); }} noValidate>
    {!initial.enabled || version ? <p className="text-sm text-body">{!initial.enabled ? "Recording and conversion are off. Ordinary file uploads remain available." :
      `FFmpeg ${version} is available.`}</p> :
      <Callout tone="warning" title="FFmpeg unavailable">Original audio can still be uploaded. Re-encoding and tasks that require duration verification may be unavailable.</Callout>}
    <Checkbox label="Enable microphone recording and WebM/Opus conversion" checked={enabled} onCheckedChange={setEnabled} disabled={busy} />
    <Field label="Maximum recording length (minutes)" hint="Between 1 and 120 minutes. A workflow recording task can set its own duration." required>
      <Input type="number" min={1} max={120} step={1} value={minutes} onChange={(event) => setMinutes(event.target.value)} disabled={busy} />
    </Field>
    <Field label="WebM bitrate (kbps)" hint="Between 24 and 256 kbps." required>
      <Input type="number" min={24} max={256} step={1} value={bitrate} onChange={(event) => setBitrate(event.target.value)} disabled={busy} />
    </Field>
    <p className="text-sm text-body">Keep original: always on. Re-encoding creates a separate WebM/Opus file. It is not bit-identical to the original.</p>
    {notice ? <Callout tone="danger" live="assertive" title="Check audio settings">{notice}</Callout> : null}
    <div><Button type="submit" disabled={!changed} loading={busy}>Save audio settings</Button></div>
  </form>;
}

function DocumentRulesEditor({ initial, busy, onSave }: {
  initial: DocumentEditingRules; busy: boolean; onSave: (rules: DocumentEditingRules) => Promise<void>;
}) {
  const [enabled, setEnabled] = useState(initial.enabled);
  const [size, setSize] = useState(String(initial.maxBytes / mebibyte));
  const [error, setError] = useState<string | null>(null);
  const maxBytes = Math.round(Number(size) * mebibyte);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 10 * mebibyte) {
      setError("Enter a document size between 1 KiB and 10 MiB.");
      return;
    }
    try { await onSave({ enabled, maxBytes }); }
    catch (cause) { if (!(cause instanceof StepUpCancelledError)) setError(errorMessage(cause, "Editor settings could not be saved.")); }
  }
  return <form className="grid min-w-0 gap-4" noValidate onSubmit={(event) => { void submit(event); }}>
    <Checkbox label="Allow editing Word documents in the portal" checked={enabled} disabled={busy} onCheckedChange={setEnabled} />
    <Field label="Maximum editor file size (MiB)" hint="Up to 10 MiB. The platform upload limit still applies." required>
      <Input type="number" min={1024 / mebibyte} max={10} step="any" value={size} disabled={busy} onChange={(event) => setSize(event.target.value)} />
    </Field>
    {error ? <Callout tone="danger" live="assertive" title="Check editor settings">{error}</Callout> : null}
    <div><Button type="submit" loading={busy} disabled={enabled === initial.enabled && maxBytes === initial.maxBytes}>Save editor settings</Button></div>
  </form>;
}

export function FilesAdminContent({ overview, saving, onSave, audioSaving, onSaveAudio, documentSaving, onSaveDocument }: {
  overview: Overview; saving: boolean; onSave: (rules: FileRules) => Promise<void>;
  audioSaving: boolean; onSaveAudio: (rules: AudioRules) => Promise<void>;
  documentSaving: boolean; onSaveDocument: (rules: DocumentEditingRules) => Promise<void>;
}) {
  return (
    <>
      <PageHeader title="File administration" description="Manage private file admission, retention, and recorded storage usage." />
      <div className="grid min-w-0 items-start gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Card title="Upload rules" description="A file’s extension and detected format must agree. Updating admission rules requires identity verification.">
          <FileRulesEditor key={JSON.stringify(overview.rules)} initial={overview.rules} supported={overview.supported} busy={saving} onSave={onSave} />
        </Card>
        <div className="grid min-w-0 gap-5">
          <Card title="Audio recording and conversion" description="Control browser recording and the worker’s WebM/Opus output.">
            <AudioRulesEditor initial={overview.audioRules} version={overview.audioVersion} key={JSON.stringify(overview.audioRules)}
              busy={audioSaving} onSave={onSaveAudio} />
          </Card>
          <Card title="Word document editing" description="An editor save creates a new version and keeps the source file.">
            <DocumentRulesEditor key={JSON.stringify(overview.documentEditingRules)} initial={overview.documentEditingRules}
              busy={documentSaving} onSave={onSaveDocument} />
          </Card>
          <Card title="Recorded storage usage" description="Includes active versions and files retained in trash. Staging and export artifacts are excluded.">
            <KeyValueList columns={1} items={[
              { label: "Stored file versions", value: overview.storedFiles.toLocaleString() },
              { label: "Stored data", value: formatBytes(overview.storedBytes) },
              { label: "Versions retained in trash", value: overview.retainedFiles.toLocaleString() },
            ]} />
          </Card>
          <Card title="Antivirus scanning" actions={<Badge tone={overview.antivirus === "not_configured" ? "warning" : "neutral"} icon={<ShieldAlert aria-hidden />}>
            {overview.antivirus === "not_configured" ? "Not configured" : "Configured"}
          </Badge>}>
            <p className="text-sm text-body">{overview.antivirus === "not_configured"
              ? "Format checks are enabled but do not replace antivirus scanning. No external scan is performed."
              : "An external scanner is registered. A new file is refused if the scanner cannot confirm it."}</p>
          </Card>
        </div>
      </div>
    </>
  );
}

export default function FilesAdminPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const toast = useToast();
  const stepUp = useStepUp();
  const overview = useQuery(trpc.files.admin.get.queryOptions());
  const save = useMutation(trpc.files.admin.setTypeRules.mutationOptions());
  const saveAudio = useMutation(trpc.files.admin.setAudioRules.mutationOptions());
  const saveDocument = useMutation(trpc.files.admin.setDocumentEditingRules.mutationOptions());
  const [verifying, setVerifying] = useState(false);

  async function change(rules: FileRules) {
    setVerifying(true);
    try {
      await stepUp.run(() => save.mutateAsync(rules), { reason: "Changing private file admission rules requires a fresh identity check." });
      await queryClient.invalidateQueries({ queryKey: trpc.files.pathKey() });
      toast.show({ tone: "success", title: "File rules saved" });
    } finally {
      setVerifying(false);
    }
  }
  async function changeAudio(rules: AudioRules) {
    setVerifying(true);
    try {
      await stepUp.run(() => saveAudio.mutateAsync(rules), { reason: "Changing audio recording and conversion requires a fresh identity check." });
      await queryClient.invalidateQueries({ queryKey: trpc.files.pathKey() });
      toast.show({ tone: "success", title: "Audio settings saved" });
    } finally { setVerifying(false); }
  }
  async function changeDocument(rules: DocumentEditingRules) {
    setVerifying(true);
    try {
      await stepUp.run(() => saveDocument.mutateAsync(rules), { reason: "Changing the Word editor requires a fresh identity check." });
      await queryClient.invalidateQueries({ queryKey: trpc.files.pathKey() });
      toast.show({ tone: "success", title: "Editor settings saved" });
    } finally { setVerifying(false); }
  }

  if (!overview.data) {
    return <>
      <PageHeader title="File administration" description="Manage private file admission, retention, and recorded storage usage."
        meta={<FolderLock aria-hidden className="size-5 text-action" />} />
      {overview.isPending ? <div role="status" aria-label="Loading file administration"><Skeleton lines={6} /></div> :
        <ErrorState title="File settings are unavailable" error={overview.error} onRetry={() => { void overview.refetch(); }} />}
    </>;
  }
  return <FilesAdminContent overview={overview.data} onSave={change} saving={save.isPending || verifying}
    onSaveAudio={changeAudio} audioSaving={saveAudio.isPending || verifying}
    onSaveDocument={changeDocument} documentSaving={saveDocument.isPending || verifying} />;
}
