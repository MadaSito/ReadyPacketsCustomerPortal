import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { Mic, Upload } from "lucide-react";
import { useLocation } from "wouter";
import type { FileCategory, FileRecord, FileUploadSlot, FileVisibility, UploadIntent, UploadPolicy } from "@server/modules/files/index";
import { apiUrl } from "@/lib/runtime";
import { AgreementDialog, type AgreementSignatureMode } from "@/lib/agreementGate";
import { sessionFetch } from "@/lib/sessionTransport";
import { Button, Callout, ConfirmDialog, Field, FileDropzone, Select, StatusBadge, Textarea } from "@/ui";
import { AudioRecorder } from "./AudioRecorder";
import { formatBytes } from "./format";
import { RecordingPreflight } from "./RecordingPreflight";
import { audioFileExtensions, extensionForRecording, pickRecorderFormat } from "./recordingDevice";

export const categoryLabels: Record<FileCategory, string> = {
  supporting: "Supporting document",
  intake_attachment: "Intake attachment",
  deliverable: "Deliverable",
};
export const visibilityLabels: Record<FileVisibility, string> = {
  customer_visible: "Customer-visible",
  staff_only: "Staff only",
};

export type UploadOutcome = { index: number; outcome: "completed" | "refused" | "unknown"; message?: string; reason?: string };
export type UploadedFileSummary = { publicId?: string; displayName: string; record?: FileRecord };
type Agreement = { policyPublicId: string; signatureMode: AgreementSignatureMode };
type PendingAgreement = Agreement & ({ indices: number[] } | { preflight: "record" | "check" });

function readAgreement(reason: unknown, details: unknown): Agreement | null {
  if (reason !== "AGREEMENT_REQUIRED" || !details || typeof details !== "object" ||
      !("policyPublicId" in details) || !("signatureMode" in details) ||
      typeof details.policyPublicId !== "string" || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(details.policyPublicId) ||
      (details.signatureMode !== "checkbox" && details.signatureMode !== "typed_name")) return null;
  return { policyPublicId: details.policyPublicId, signatureMode: details.signatureMode };
}

const uploadRefusals = new Map([
  ["UPLOAD_REQUEST_TOO_LARGE", "The total upload exceeds the request limit. Choose fewer or smaller files."],
  ["TOO_MANY_FILES", "This batch exceeds the file count limit."],
  ["ORDER_LOCKED", "This order is locked for file changes."],
  ["ORDER_ACCEPTANCE_REQUIRED", "Accept the order's required policy before uploading files or saving a recording."],
  ["AGREEMENT_REQUIRED", "Accept the order agreement before uploading files or saving a recording."],
  ["PHASE_LOCKED", "This phase is locked for file changes."],
  ["STAGE_LOCKED", "This phase is locked for file changes."],
  ["STAGE_REQUIRED", "Choose the phase this file belongs to."],
  ["UPLOAD_SLOT_STATUS_CHANGED", "The order status changed. Reload to see the current upload slots."],
  ["UPLOAD_SLOT_UNAVAILABLE", "This upload slot is no longer available to you."],
  ["AUDIT_WRITE_FAILED", "A security record could not be saved. Reload the list to confirm which files were saved."],
]);

export const UNKNOWN_FILE_REFUSAL = "This file could not be accepted. Check the format and try again.";

const fileRefusals = new Map([
  ["INVALID_FILE_RANGE", "We could not inspect this file. Make sure the file is not damaged, or save a fresh copy and upload it again."],
  ["INVALID_FILE_REFERENCE", "We could not verify and save this file right now. Please upload it again."],
  ["INVALID_OBJECT_KEY", "We could not verify and save this file right now. Please upload it again."],
  ["INVALID_OBJECT_NAMESPACE", "We could not verify and save this file right now. Please upload it again."],
  ["INVALID_FILE_LIMIT", "We could not verify and save this file right now. Please upload it again."],
  ["INVALID_MULTIPART", "We could not read the uploaded file data. Choose the file and try again."],
  ["OBJECT_BUSY", "Storage was busy while saving this file. Please upload it again."],
  ["OBJECT_EXISTS", "We could not save this file right now. Please upload it again."],
  ["STORAGE_UNSAFE", "Private file storage is temporarily unavailable. Please try again shortly."],
  ["FILE_BYTES_UNAVAILABLE", "We could not verify and save this file right now. Please upload it again."],
  ["FILE_INTEGRITY_MISMATCH", "The uploaded file appeared incomplete or damaged. Please upload a fresh copy."],
  ["INVALID_FILE_NAME", "Rename this file so it ends with one of the approved file extensions, then try again."],
  ["FILE_TYPE_DISABLED", "This file format is not enabled for this upload. Choose one of the approved formats shown above."],
  ["FILE_TYPE_MISMATCH", "This file's contents do not match its extension or an approved format. Save or export a fresh copy and try again."],
  ["FILE_TOO_LARGE", "This file is larger than the allowed size limit."],
  ["INVALID_FILE_SIZE", "This file is empty or exceeds the allowed size limit."],
  ["PHASE_FILE_SIZE_LIMIT", "This file exceeds the size limit for this phase."],
  ["DOCUMENT_TOO_LARGE", "This Word document exceeds the allowed size limit."],
  ["FILE_SCAN_REFUSED", "This file was blocked by security scanning. Check the file and upload a clean copy."],
  ["FILE_SCANNER_UNAVAILABLE", "Security scanning is temporarily unavailable. Please try uploading again in a moment."],
  ["UPLOAD_RECORDING_TYPE", "Recordings must use one of the supported audio formats."],
  ["UPLOAD_PHASE_FILE_TYPE", "This file format does not match the selected phase upload action."],
  ["UPLOAD_SLOT_FILE_TYPE", "This file format or visibility does not match the workflow requirement."],
  ["UPLOAD_TASK_METHOD", "Use the file picker or recording option required by this task."],
  ["INVALID_PHASE_UPLOAD", "Choose an approved upload action for this phase."],
  ["UPLOAD_SLOT_PRIVATE", "Workflow requirement files must remain customer-visible."],
  ["UPLOAD_SLOT_FULL", "This upload slot has reached its file count limit."],
  ["PHASE_FILE_COUNT_LIMIT", "This phase has reached its file count limit for this format."],
  ["PHASE_CAPACITY_REACHED", "This phase has reached its upload limit."],
  ["AUDIO_DURATION_EXCEEDED", "This audio file exceeds the maximum length allowed for this phase or task."],
  ["AUDIO_DURATION_UNVERIFIED", "We could not read the length of this audio file. Export it as WebM, WAV, or M4A and try again."],
  ["PHASE_AUDIO_DURATION_LIMIT", "This audio file exceeds the remaining audio time allowed in this phase."],
  ["INVALID_AUDIO_TRANSCRIPT", "Optional transcripts can only be included with a single audio file (up to 4,000 characters)."],
  ["FILE_POLICY_CHANGED", "The upload rules changed while your file was uploading. Reload the page and try again."],
  ["ORDER_ACCESS_CHANGED", "This order changed while your file was uploading. Reload the page and try again."],
  ["STAGE_CHANGED", "The current phase changed while your file was uploading. Reload the page and try again."],
  ["STAGE_NOT_OPEN", "Uploads are not open for this phase right now."],
  ["STAGE_NOT_FOUND", "This phase is no longer available for uploads."],
  ["STAGE_ACTION_OFF", "Uploads are not enabled for this phase action."],
  ["FILE_VERSION_CHANGED", "Someone already uploaded a newer version of this file. Reload the file list first."],
  ["FILE_VERSION_SCOPE", "A replacement version must keep the original file's phase, category, and visibility."],
  ["FILE_CUSTOMER_VERSION_CHANGED", "Another staff member changed which version is shown to the customer. Reload the file list and try again."],
  ["FILE_CUSTOMER_VERSION_UNAVAILABLE", "This file does not support choosing a separate customer version."],
  ["FILE_CUSTOMER_VERSION_INCONSISTENT", "To show the new version to the customer, upload it as customer visible."],
  ["FILE_EDIT_UNAVAILABLE", "This file cannot be edited right now because a specific version is pinned for your view."],
  ["UPLOAD_INTERRUPTED", "The upload stopped before finishing. Please upload the file again."],
  ["RECORDING_DISABLED", "Audio recording is currently turned off."],
  ["FILE_STAFF_ONLY", "Your account does not have permission to upload with these settings."],
  ["GRANT_READ_ONLY", "Your access to this order is read-only."],
  ["CAPABILITY_NOT_GRANTED", "Your account does not have permission to upload files here."],
  ["STEP_UP_REQUIRED", "Confirm your password and authentication code, then try uploading again."],
  ["ACCOUNT_STEP_PENDING", "Finish the pending security step on your account before uploading files."],
]);

export const POLICY_REFUSAL_CODES = new Set([
  "FILE_TYPE_DISABLED",
  "INVALID_FILE_SIZE",
  "FILE_TOO_LARGE",
  "PHASE_FILE_SIZE_LIMIT",
  "DOCUMENT_TOO_LARGE",
  "FILE_TYPE_MISMATCH",
  "UPLOAD_SLOT_FULL",
  "UPLOAD_SLOT_FILE_TYPE",
  "UPLOAD_SLOT_UNAVAILABLE",
  "UPLOAD_PHASE_FILE_TYPE",
  "PHASE_FILE_COUNT_LIMIT",
  "PHASE_CAPACITY_REACHED",
  "AUDIO_DURATION_EXCEEDED",
  "PHASE_AUDIO_DURATION_LIMIT",
  "FILE_POLICY_CHANGED",
  "RECORDING_DISABLED",
  "UPLOAD_REQUEST_TOO_LARGE",
  "TOO_MANY_FILES",
]);

export function describeFileRefusal(reason?: string): string {
  if (reason) {
    const mapped = fileRefusals.get(reason) ?? uploadRefusals.get(reason);
    if (mapped) return mapped;
  }
  return UNKNOWN_FILE_REFUSAL;
}

const AUDIO_CANDIDATE_EXTENSIONS = new Set<string>([...audioFileExtensions, "aac", "caf"]);

function isAudioFileCandidate(file: File | undefined): boolean {
  if (!file) return false;
  if (file.type.toLowerCase().split("/")[0] === "audio") return true;
  const dot = file.name.lastIndexOf(".");
  if (dot <= 0) return false;
  return AUDIO_CANDIDATE_EXTENSIONS.has(file.name.slice(dot + 1).toLowerCase());
}

function readDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function readUploadedRecord(value: unknown): FileRecord | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const createdAt = readDate(candidate.createdAt);
  if (
    typeof candidate.publicId !== "string" ||
    typeof candidate.orderPublicId !== "string" ||
    typeof candidate.logicalPublicId !== "string" ||
    typeof candidate.displayName !== "string" ||
    typeof candidate.extension !== "string" ||
    typeof candidate.contentType !== "string" ||
    typeof candidate.sha256 !== "string" ||
    typeof candidate.size !== "number" ||
    typeof candidate.version !== "number" ||
    (candidate.visibility !== "customer_visible" && candidate.visibility !== "staff_only") ||
    (candidate.category !== "supporting" && candidate.category !== "intake_attachment" && candidate.category !== "deliverable") ||
    !createdAt
  ) {
    return undefined;
  }
  return {
    ...(candidate as unknown as FileRecord),
    createdAt,
    deletedAt: readDate(candidate.deletedAt),
    supersededAt: readDate(candidate.supersededAt),
  };
}

function decodeResults(data: unknown, count: number): (UploadOutcome & { agreement: Agreement | null; record?: FileRecord })[] {
  if (!data || typeof data !== "object" || !("results" in data) || !Array.isArray(data.results)) return [];
  const seen = new Set<number>();
  const results: (UploadOutcome & { agreement: Agreement | null; record?: FileRecord })[] = [];
  for (const item of data.results as unknown[]) {
    if (!item || typeof item !== "object" || !("index" in item) || !("outcome" in item) ||
        typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 0 || item.index >= count ||
        seen.has(item.index) || (item.outcome !== "refused" && item.outcome !== "completed" && item.outcome !== "unknown")) continue;
    seen.add(item.index);
    const reason = "reason" in item && typeof item.reason === "string" ? item.reason.slice(0, 80) : undefined;
    results.push({ index: item.index, outcome: item.outcome, reason,
      agreement: item.outcome === "refused" ? readAgreement(reason, "details" in item ? item.details : undefined) : null,
      record: item.outcome === "completed" && "file" in item ? readUploadedRecord(item.file) : undefined,
      message: item.outcome === "refused"
        ? describeFileRefusal(reason)
        : item.outcome === "unknown"
          ? "The upload could not be confirmed. Try again."
          : undefined });
  }
  return results;
}

export interface FileUploadPanelProps {
  orderId: string;
  staff: boolean;
  policy: UploadPolicy;
  replace?: {
    id: string;
    category: FileCategory;
    visibility: FileVisibility;
    customerVersionLock?: number | null;
    canChangeCustomerVersion?: boolean;
  };
  slot?: FileUploadSlot & { statusKey: string };
  audio?: { enabled: boolean; maxMinutes: number } | null;
  launchRecording?: boolean;
  phase?: { key: string; intent?: UploadIntent };
  maxSeconds?: number;
  disabled?: boolean;
  onPendingChange?: (count: number) => void;
  onUploaded?: (files: UploadedFileSummary[]) => void;
  /** Called when the server refuses an upload due to a policy/limit change so the caller can immediately refetch live limits. */
  onPolicyRefused?: () => void | Promise<void>;
  onChanged: () => void | Promise<void>;
}

type QueuedLeaveGuard = {
  clear: () => void;
  getCurrentPath: () => string;
  prompt: (dest: string) => void;
};

const queuedLeaveGuards = new Map<symbol, QueuedLeaveGuard>();
let removeGlobalLeaveListeners: (() => void) | null = null;

function syncGlobalLeaveListeners(): void {
  if (queuedLeaveGuards.size === 0) {
    removeGlobalLeaveListeners?.();
    removeGlobalLeaveListeners = null;
    return;
  }
  if (removeGlobalLeaveListeners) return;

  const onBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = "";
  };

  const onDocumentClick = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = event.target instanceof Element ? event.target : null;
    const anchor = target?.closest("a[href]");
    if (!(anchor instanceof HTMLAnchorElement)) return;
    if (anchor.target && anchor.target !== "_self") return;
    if (anchor.hasAttribute("download")) return;
    const rawHref = anchor.getAttribute("href");
    if (!rawHref || rawHref.charAt(0) === "#") return;
    let url: URL;
    try {
      url = new URL(rawHref, window.location.origin);
    } catch {
      return;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (url.origin !== window.location.origin) return;
    const dest = `${url.pathname}${url.search}${url.hash}`;
    const [firstGuard] = queuedLeaveGuards.values();
    if (!firstGuard) return;
    if (dest === firstGuard.getCurrentPath()) return;
    event.preventDefault();
    event.stopPropagation();
    firstGuard.prompt(dest);
  };

  window.addEventListener("beforeunload", onBeforeUnload);
  document.addEventListener("click", onDocumentClick, true);
  removeGlobalLeaveListeners = () => {
    window.removeEventListener("beforeunload", onBeforeUnload);
    document.removeEventListener("click", onDocumentClick, true);
  };
}

type PostUploadFocusTarget =
  | { kind: "retry"; index: number }
  | { kind: "staffConfirm" };

export function FileUploadPanel({ orderId, staff, policy, replace, slot, audio, phase, maxSeconds,
  disabled = false, launchRecording = false, onPendingChange, onUploaded, onPolicyRefused, onChanged }: FileUploadPanelProps) {
  const [currentLocationPath, navigate] = useLocation();
  const hintId = useId();
  const staffCalloutId = `${hintId}-not-uploaded`;
  const captureId = useId();
  const recordButton = useRef<HTMLButtonElement>(null);
  const checkButton = useRef<HTMLButtonElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const retryButtonsRef = useRef<Map<number, HTMLButtonElement>>(new Map());
  const dropzoneWrapRef = useRef<HTMLDivElement>(null);
  const postUploadFocusRef = useRef<PostUploadFocusTarget | null>(null);
  const restoreCustomerFocusRef = useRef<HTMLElement | null>(null);
  const focusUploadSelectionRef = useRef(false);
  const transcriptInput = useRef<HTMLTextAreaElement>(null);
  const [category, setCategory] = useState<FileCategory>(replace?.category ?? "supporting");
  const [visibility, setVisibility] = useState<FileVisibility>(replace?.visibility ?? "customer_visible");
  const [customerVersion, setCustomerVersion] = useState<"updated" | "original">("updated");
  const [selection, setSelection] = useState<File[]>([]);
  const [recording, setRecording] = useState(false);
  const [results, setResults] = useState<UploadOutcome[]>([]);
  const [agreement, setAgreement] = useState<PendingAgreement | null>(null);
  const [activeUpload, setActiveUpload] = useState<number[]>([]);
  const [pendingLeaveHref, setPendingLeaveHref] = useState<string | null>(null);
  const running = activeUpload.length > 0;
  const [message, setMessage] = useState<string | null>(null);
  const [transcript, setTranscript] = useState("");
  const [checking, setChecking] = useState<"record" | "check" | null>(() =>
    launchRecording && audio?.enabled && slot?.kind === "audio" && slot.capture !== "upload" ? "record" : null);
  const [preflightComplete, setPreflightComplete] = useState(false);
  const [checkedMaxSeconds, setCheckedMaxSeconds] = useState<number>();
  const [deviceId, setDeviceId] = useState("");
  const [showRecorder, setShowRecorder] = useState(false);
  const [showCapture, setShowCapture] = useState(false);
  const maxFiles = replace ? 1 : Math.min(policy.maxFiles, slot?.maxCount ?? policy.maxFiles);
  const slotKindExtensions = slot
    ? (slot.kind === "audio"
        ? (policy.audioExtensions ?? policy.extensions.filter((ext) => (audioFileExtensions as readonly string[]).includes(ext)))
        : (policy.documentExtensions ?? policy.extensions.filter((ext) => !(audioFileExtensions as readonly string[]).includes(ext))))
    : policy.extensions;
  const extensions = slot
    ? slotKindExtensions.filter((extension) => !slot.allowedTypes.length || slot.allowedTypes.includes(extension))
    : slotKindExtensions;
  const canPick = phase?.intent !== "recording" && slot?.acceptsUpload !== false && slot?.capture !== "record";
  const canRecord = (!phase?.intent || phase.intent === "recording") && audio?.enabled && slot?.acceptsUpload !== false && slot?.capture !== "upload" &&
    slot?.kind !== "document" && audioFileExtensions.some((extension) => extensions.includes(extension));
  const selectedSingleAudio = selection.length === 1 && (slot?.kind === "audio" || isAudioFileCandidate(selection[0]));
  const preUploadAudio = !staff && selection.length === 0 && (slot?.kind === "audio" || phase?.intent === "recording" || phase?.intent === "prerecorded_audio");
  const allowsTranscript = selectedSingleAudio || preUploadAudio;
  const categories = (Object.keys(categoryLabels) as FileCategory[]).filter((key) => staff || key !== "deliverable");
  const byIndex = new Map(results.map((result) => [result.index, result]));
  const queuedIndices = selection.flatMap((_, index) => !byIndex.get(index)?.outcome ? [index] : []);
  const retryAfterAgreement = agreement && "indices" in agreement ? agreement.indices : [];
  // F2: refused and failed ("unknown") rows never count as pending; pending is zero unless files are queued, in flight, or paused on agreement.
  const pendingCount = selection.filter((_, index) => {
    const outcome = byIndex.get(index)?.outcome;
    return activeUpload.includes(index) || retryAfterAgreement.includes(index) || !outcome;
  }).length;
  const reportPending = useEffectEvent((count: number) => onPendingChange?.(count));
  // Let the wizard update its Next/Submit guard before the new uploader state becomes interactive.
  useLayoutEffect(() => { reportPending(pendingCount); }, [pendingCount]);
  useLayoutEffect(() => () => { reportPending(0); }, []);

  const hasQueuedStaffFiles = staff && queuedIndices.length > 0 && !running;
  useEffect(() => {
    if (!focusUploadSelectionRef.current) return;
    focusUploadSelectionRef.current = false;
    uploadButton.current?.focus();
    const frame = window.requestAnimationFrame(() => {
      uploadButton.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [selection]);

  const clearQueuedSelection = useEffectEvent(() => {
    setSelection([]);
    setResults([]);
    setMessage(null);
    setTranscript("");
    setPendingLeaveHref(null);
  });
  const getCurrentPath = useEffectEvent(() => {
    const windowFull = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    return windowFull !== "/" ? windowFull : currentLocationPath;
  });
  const promptLeave = useEffectEvent((dest: string) => {
    setPendingLeaveHref(dest);
  });

  useEffect(() => {
    if (!hasQueuedStaffFiles) return;
    const token = Symbol("staff-queued-files");
    queuedLeaveGuards.set(token, { clear: clearQueuedSelection, getCurrentPath, prompt: promptLeave });
    syncGlobalLeaveListeners();
    return () => {
      queuedLeaveGuards.delete(token);
      syncGlobalLeaveListeners();
    };
  }, [hasQueuedStaffFiles]);

  function confirmLeave() {
    const dest = pendingLeaveHref;
    setPendingLeaveHref(null);
    for (const guard of [...queuedLeaveGuards.values()]) {
      guard.clear();
    }
    if (dest) navigate(dest);
  }

  function choose(files: File[], isRecording = false) {
    setMessage(null);
    setResults([]);
    setAgreement(null);
    if (!files.length || staff) setTranscript("");
    setRecording(isRecording);
    if (!files.length) {
      setSelection([]);
      return;
    }
    if (files.length > maxFiles) {
      setSelection([]);
      setMessage(`Choose at most ${maxFiles} ${maxFiles === 1 ? "file" : "files"} per upload.`);
      return;
    }
    if (files.some((file) => file.size > policy.maxFileBytes)) {
      setSelection([]);
      setMessage(`Choose files no larger than ${formatBytes(policy.maxFileBytes)} each.`);
      return;
    }
    if (files.reduce((total, file) => total + file.size, 0) + 1024 > policy.maxRequestBytes) {
      setSelection([]);
      setMessage(`Choose files that fit within the ${formatBytes(policy.maxRequestBytes)} request limit.`);
      return;
    }
    setSelection(files);
    if (staff) {
      focusUploadSelectionRef.current = true;
    } else {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !dropzoneWrapRef.current?.contains(active)) {
        restoreCustomerFocusRef.current = active;
      } else if (!isRecording) {
        restoreCustomerFocusRef.current = dropzoneWrapRef.current?.querySelector<HTMLButtonElement>("button") ?? null;
      } else {
        restoreCustomerFocusRef.current = null;
      }
      void upload(files.map((_, index) => index), files, isRecording);
    }
  }

  function chooseRecording(file: File) {
    const suffix = file.name.split(".").at(-1)?.toLowerCase();
    const extension = suffix && (audioFileExtensions as readonly string[]).includes(suffix)
      ? (extensions.includes(suffix as typeof extensions[number]) ? suffix : undefined)
      : extensionForRecording(file.type, extensions);
    if (!extension) { setMessage("This recording format is not accepted by this order. Choose an approved audio format."); return; }
    const closingRecorder = showRecorder;
    setShowRecorder(false);
    choose([suffix === extension ? file : new File([file], `recording.${extension}`, { type: file.type })], true);
    if (!staff && closingRecorder) {
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body || document.activeElement === null) recordButton.current?.focus();
      });
    }
  }

  function openRecorder(fallback = false) {
    if (fallback || pickRecorderFormat(extensions) === null || window.isSecureContext === false || !navigator.mediaDevices?.getUserMedia) {
      setShowCapture(true);
      setShowRecorder(false);
    } else setShowRecorder(true);
  }

  async function upload(indices = selection.map((_, index) => index), overrideFiles?: File[], overrideRecording?: boolean) {
    const currentSelection = overrideFiles ?? selection;
    const isRec = overrideRecording ?? recording;
    if (!indices.length || running || disabled) return;
    if (!postUploadFocusRef.current) {
      const retryIndex = indices.length === 1 ? indices[0] : undefined;
      if (retryIndex !== undefined && retryButtonsRef.current.get(retryIndex) === document.activeElement) {
        postUploadFocusRef.current = { kind: "retry", index: retryIndex };
      } else if (staff && document.activeElement === uploadButton.current) {
        postUploadFocusRef.current = { kind: "staffConfirm" };
      }
    }
    setActiveUpload(indices);
    setMessage(null);
    setAgreement(null);
    function update(outcomes: UploadOutcome[]) {
      setResults((prior) => [...prior.filter((result) => !indices.includes(result.index)), ...outcomes]);
    }
    const choosesCustomerVersion = Boolean(
      replace && staff && !slot && replace.canChangeCustomerVersion && replace.visibility !== "staff_only",
    );
    const effectiveVisibility: FileVisibility = slot
      ? "customer_visible"
      : choosesCustomerVersion
        ? (customerVersion === "updated" ? "customer_visible" : "staff_only")
        : replace
          ? replace.visibility
          : visibility;
    const effectiveCategory = replace ? replace.category : category;
    const query = new URLSearchParams({ category: effectiveCategory, visibility: effectiveVisibility });
    if (phase) {
      query.set("stageKey", phase.key);
      query.set("intent", phase.intent ?? (isRec ? "recording" : slot?.kind === "audio" ? "prerecorded_audio" : "document"));
    } else if (isRec) query.set("source", "recording");
    if (slot) {
      query.set("slotKey", slot.key);
      query.set("statusKey", slot.statusKey);
    }
    if (replace) {
      query.set("versionOf", replace.id);
      if (choosesCustomerVersion) {
        query.set("customerVersion", customerVersion);
        query.set("customerVersionLock", String(replace.customerVersionLock ?? 0));
      }
    }
    const payload = new FormData();
    for (const index of indices) payload.append("files", currentSelection[index]!);
    const singleFile = indices.length === 1 ? currentSelection[indices[0]!] : undefined;
    const canIncludeTranscript = Boolean(singleFile) && (slot?.kind === "audio" || isRec || isAudioFileCandidate(singleFile));
    if (canIncludeTranscript && transcript.trim()) payload.append("transcript", transcript.trim());
    const completedFiles: UploadedFileSummary[] = [];
    let policyRefused = false;
    try {
      const response = await sessionFetch(apiUrl(`/api/files/upload/${encodeURIComponent(orderId)}?${query.toString()}`), {
        method: "POST", body: payload, cache: "no-store",
      });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const safe = body && typeof body === "object" && "safe" in body ? body.safe : null;
        const reason = safe && typeof safe === "object" && "reasonCode" in safe && typeof safe.reasonCode === "string" ? safe.reasonCode : "";
        const pending = readAgreement(reason, safe && typeof safe === "object" && "details" in safe ? safe.details : undefined);
        if (pending) {
          setAgreement({ ...pending, indices });
          return;
        }
        if (reason && POLICY_REFUSAL_CODES.has(reason)) policyRefused = true;
        const refusalText = reason ? (uploadRefusals.get(reason) ?? fileRefusals.get(reason)) : undefined;
        if ([401, 403, 404, 409, 413, 429].includes(response.status) || uploadRefusals.has(reason) && reason !== "AUDIT_WRITE_FAILED") {
          const reasonMessage = refusalText ?? UNKNOWN_FILE_REFUSAL;
          setMessage(reasonMessage);
          update(indices.map((index) => ({ index, outcome: "refused", reason: reason || undefined, message: reasonMessage })));
        } else {
          setMessage(refusalText ?? "The upload was not confirmed. Reload the file list before retrying.");
          update(indices.map((index) => ({ index, outcome: "unknown", message: "The upload could not be confirmed. Try again." })));
        }
      } else {
        const outcomes = decodeResults(body, indices.length);
        const pending = outcomes.find((result) => result.agreement !== null)?.agreement;
        const retryIndices: number[] = [];
        update(indices.map((index, position) => {
          const result = outcomes.find((item) => item.index === position);
          if (pending && result?.agreement?.policyPublicId === pending.policyPublicId && result.agreement.signatureMode === pending.signatureMode) retryIndices.push(index);
          if (result?.outcome === "refused" && result.reason && POLICY_REFUSAL_CODES.has(result.reason)) policyRefused = true;
          if (result?.outcome === "completed") {
            completedFiles.push({
              publicId: result.record?.publicId,
              displayName: result.record?.displayName ?? currentSelection[index]!.name,
              record: result.record,
            });
          }
          return { index, outcome: result?.outcome ?? "unknown", message: result?.message, reason: result?.reason };
        }));
        if (pending && retryIndices.length) setAgreement({ ...pending, indices: retryIndices });
      }
    } catch {
      setMessage("The connection ended before the uploads were confirmed. Reload the file list before retrying.");
      update(indices.map((index) => ({ index, outcome: "unknown", message: "The connection ended before the upload was confirmed. Try again." })));
    } finally {
      setActiveUpload([]);
      if (completedFiles.length && !staff) setTranscript("");
      if (completedFiles.length) onUploaded?.(completedFiles);
      if (policyRefused && onPolicyRefused) void Promise.resolve(onPolicyRefused()).catch(() => {});
      void Promise.resolve(onChanged()).catch(() => {});
    }
  }

  const accept = extensions.flatMap((ext) => ext === "jpg" ? [".jpg", ".jpeg"] : [`.${ext}`]).join(",");
  const finished = selection.length > 0 && results.length === selection.length && !running;
  const confirmedCount = results.filter((result) => result.outcome === "completed").length;
  const refusedCount = results.filter((result) => result.outcome === "refused").length;
  const unknownCount = results.filter((result) => result.outcome === "unknown").length;
  const choosesCustomerVersion = Boolean(
    replace && staff && !slot && replace.canChangeCustomerVersion && replace.visibility !== "staff_only",
  );
  const effectiveVisibility: FileVisibility = slot
    ? "customer_visible"
    : choosesCustomerVersion
      ? (customerVersion === "updated" ? "customer_visible" : "staff_only")
      : replace
        ? replace.visibility
        : visibility;
  const effectiveVisibilityLabel = visibilityLabels[effectiveVisibility];
  const showStaffUploadButton = staff && (running || queuedIndices.length > 0);
  const baseHint = `Approved formats: ${extensions.map((ext) => ext.toUpperCase()).join(", ")}. Up to ${maxFiles} per upload.`;
  const dropzoneHint = staff
    ? `${baseHint} Selected files are not uploaded until you confirm.`
    : `${baseHint} Files upload as soon as you choose them.`;
  const finishedDetail = [
    ...(refusedCount > 0 ? [`${refusedCount} ${refusedCount === 1 ? "file was" : "files were"} refused — check the reason shown below.`] : []),
    ...(unknownCount > 0 ? [`${unknownCount} ${unknownCount === 1 ? "file" : "files"} could not be confirmed — use Try again below.`] : []),
  ].join(" ");
  const statusAnnouncement = running
    ? "Sending and validating selected files…"
    : agreement
      ? "Accept the order agreement before uploading or recording."
      : hasQueuedStaffFiles
        ? queuedIndices.length === 1
          ? `Not uploaded yet. ${selection[queuedIndices[0]!]!.name} is selected and waiting for your confirmation.`
          : `Not uploaded yet. ${queuedIndices.length} files are selected and waiting for your confirmation.`
        : message ?? "";
  useEffect(() => {
    if (running) return;
    const focusTarget = postUploadFocusRef.current;
    postUploadFocusRef.current = null;
    const active = document.activeElement;
    const hiddenInput = dropzoneWrapRef.current?.querySelector("input[type='file']");
    const focusDropped = active === document.body || active === null || active === hiddenInput;

    if (focusTarget?.kind === "retry") {
      const retryButton = retryButtonsRef.current.get(focusTarget.index);
      if (retryButton?.isConnected) {
        if (focusDropped) retryButton.focus();
      } else if (focusDropped) {
        (uploadButton.current ?? clearButton.current)?.focus();
      }
      restoreCustomerFocusRef.current = null;
      return;
    }

    if (focusTarget?.kind === "staffConfirm" && !showStaffUploadButton && focusDropped) {
      clearButton.current?.focus();
    }

    const customerTarget = restoreCustomerFocusRef.current;
    if (!staff && customerTarget?.isConnected && focusDropped) {
      customerTarget.focus();
    }
    restoreCustomerFocusRef.current = null;
  }, [running, showStaffUploadButton, staff]);
  return (
    <div className="grid min-w-0 gap-4">
      {!replace && (staff || !phase) ? <div className="grid gap-4 sm:grid-cols-2">
        <Field label="File category">
          <Select value={category} onChange={(e) => setCategory(e.target.value as FileCategory)}
            options={categories.map((value) => ({ value, label: categoryLabels[value] }))} disabled={running || disabled} />
        </Field>
        {staff && !slot ? <Field label="Visibility">
          <Select value={visibility} onChange={(e) => setVisibility(e.target.value as FileVisibility)} disabled={running || disabled}
            options={Object.entries(visibilityLabels).map(([value, label]) => ({ value, label }))} />
        </Field> : null}
      </div> : null}
      {choosesCustomerVersion ? (
        <fieldset className="grid gap-2 rounded-[var(--radius-control)] border border-line bg-surface-muted p-3">
          <legend className="px-1 text-sm font-medium text-ink">Which version should the customer see?</legend>
          <div className="flex items-start gap-2 text-sm text-body">
            <input
              id="replace-customer-version-updated"
              type="radio"
              name="replace-customer-version"
              value="updated"
              checked={customerVersion === "updated"}
              disabled={running || disabled}
              onChange={() => setCustomerVersion("updated")}
              className="mt-1"
            />
            <label htmlFor="replace-customer-version-updated" className="cursor-pointer">
              <span className="font-medium text-ink">Show updated version to customer</span>
              <span className="block text-xs text-muted">Customers will see this new version instead of the previous one.</span>
            </label>
          </div>
          <div className="flex items-start gap-2 text-sm text-body">
            <input
              id="replace-customer-version-original"
              type="radio"
              name="replace-customer-version"
              value="original"
              checked={customerVersion === "original"}
              disabled={running || disabled}
              onChange={() => setCustomerVersion("original")}
              className="mt-1"
            />
            <label htmlFor="replace-customer-version-original" className="cursor-pointer">
              <span className="font-medium text-ink">Keep original for customer</span>
              <span className="block text-xs text-muted">Customers keep seeing their current version; this new version is saved as staff only.</span>
            </label>
          </div>
        </fieldset>
      ) : null}
      {slot ? (
        <p className="text-sm text-body">
          {replace && staff
            ? "Task files always show customers the latest version, so this new version will be customer visible."
            : "Files in this slot are visible to authorized order readers."}
        </p>
      ) : null}
      {preUploadAudio ? <Field label="Audio transcript (optional)" hint="Plain text, up to 4,000 characters. The transcript has the same access rules as the recording.">
        <Textarea ref={transcriptInput} value={transcript} disabled={running || disabled} maxLength={4000} onChange={(event) => setTranscript(event.target.value)} rows={3} />
      </Field> : null}
      {extensions.length ? (
        <dl
          data-upload-limits="live"
          aria-label="Current upload limits"
          className="flex min-w-0 flex-wrap gap-x-4 gap-y-1 rounded-[var(--radius-control)] border border-line bg-surface-subtle px-3 py-2 text-xs text-body break-words [overflow-wrap:anywhere]"
        >
          <div className="flex min-w-0 flex-wrap gap-1">
            <dt className="font-medium text-ink">Formats:</dt>
            <dd className="min-w-0 break-words">{extensions.map((ext) => ext.toUpperCase()).join(", ")}</dd>
          </div>
          <div className="flex min-w-0 flex-wrap gap-1">
            <dt className="font-medium text-ink">Max size:</dt>
            <dd>{formatBytes(policy.maxFileBytes)} per file</dd>
          </div>
          <div className="flex min-w-0 flex-wrap gap-1">
            <dt className="font-medium text-ink">Files per upload:</dt>
            <dd>{maxFiles === 1 ? "1 file per upload" : `Up to ${maxFiles} files per upload`}</dd>
          </div>
          {maxSeconds && (slot?.kind === "audio" || phase?.intent === "recording" || phase?.intent === "prerecorded_audio" || canRecord) ? (
            <div className="flex min-w-0 flex-wrap gap-1">
              <dt className="font-medium text-ink">Audio length:</dt>
              <dd>Up to {Math.max(1, Math.ceil(maxSeconds / 60))} min</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      {canPick && extensions.length ? <div ref={dropzoneWrapRef} className="min-w-0"><FileDropzone onFiles={choose} accept={accept} multiple={maxFiles !== 1} maxSize={policy.maxFileBytes}
        busy={running} disabled={disabled} announceSelection={false} label={replace ? "Choose replacement file" : "Choose files"}
        hint={dropzoneHint} /></div> :
        canPick ? <Callout tone="warning" title="Uploads paused">No file formats are enabled. Existing files remain available to authorized readers.</Callout> : null}
      {canRecord ? <div className="flex flex-wrap gap-2">
        <Button ref={recordButton} leadingIcon={<Mic aria-hidden />} disabled={running || disabled || queuedIndices.length > 0} onClick={() => {
          if (preflightComplete) openRecorder();
          else setChecking("record");
        }}>Record</Button>
        <Button ref={checkButton} variant="ghost" disabled={running || disabled || showRecorder} onClick={() => setChecking("check")}>Check microphone</Button>
      </div> : null}
      {checking && canRecord && !disabled ? <RecordingPreflight orderId={orderId} slotKey={slot?.key} stageKey={phase?.key} deviceId={deviceId} onDevice={setDeviceId}
        onAgreementRequired={(pending) => { setAgreement({ ...pending, preflight: checking }); setChecking(null); }}
        onClose={() => {
          const trigger = checking === "record" ? recordButton : checkButton;
          setChecking(null);
          window.requestAnimationFrame(() => trigger.current?.focus());
        }}
        onContinue={(fallback, seconds) => {
          setCheckedMaxSeconds(seconds);
          setChecking(null); setPreflightComplete(true); openRecorder(fallback);
          window.requestAnimationFrame(() => document.getElementById(fallback ? captureId : `${captureId}-recorder`)?.focus());
        }} /> : null}
      {canRecord && showRecorder && !running && !disabled && queuedIndices.length === 0 ?
        <div id={`${captureId}-recorder`} tabIndex={-1} className="min-w-0">
          <AudioRecorder extensions={extensions} immediateUpload={!staff} maxSeconds={Math.min(
            (slot?.maxMinutes ?? audio.maxMinutes) * 60, maxSeconds ?? Infinity, checkedMaxSeconds ?? Infinity)}
          maxBytes={Math.min(policy.maxFileBytes, policy.maxRequestBytes - 1024)}
          deviceId={deviceId} onUnavailable={() => setShowCapture(true)} onChoose={chooseRecording} />
          <Button className="mt-2" variant="ghost" onClick={() => { setShowRecorder(false); window.requestAnimationFrame(() => recordButton.current?.focus()); }}>Close recorder</Button>
        </div> : null}
      {canRecord && showCapture && !running && !disabled && queuedIndices.length === 0 ? <div className="grid min-w-0 gap-2">
        <label className="font-medium text-ink" htmlFor={captureId}>Record with your device</label>
        <input className="w-full min-w-0 rounded-md border border-line bg-surface p-2 text-sm text-ink" id={captureId} aria-describedby={`${captureId}-hint`}
          type="file" accept="audio/*" capture onChange={(event) => {
            const [file] = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (file) chooseRecording(file);
          }} />
        <p id={`${captureId}-hint`} className="text-sm text-body">Some devices open a file picker instead. The server checks the selected file and enforces the task’s recording limits.</p>
      </div> : null}
      {!canPick && !canRecord ? <Callout tone="info" title="Recording unavailable">This task requires a recording, but browser recording is disabled or no audio formats are enabled.</Callout> : null}
      {message ? <Callout tone="warning" title="Upload notice">{message}</Callout> : null}
      {!message && finished && refusedCount > 0 && !agreement ? (
        <Callout tone="warning" title={refusedCount === 1 ? "File not uploaded" : `${refusedCount} files not uploaded`}>
          Check the reason shown beside {refusedCount === 1 ? "the refused file" : "each refused file"} below.
        </Callout>
      ) : null}
      {agreement ? <AgreementDialog open policyPublicId={agreement.policyPublicId} signatureMode={agreement.signatureMode}
        onClose={() => { setAgreement(null); setMessage("Accept the order agreement before uploading or recording."); }}
        onAccepted={() => {
          if ("indices" in agreement) return upload(agreement.indices);
          setAgreement(null);
          setChecking(agreement.preflight);
        }} /> : null}
      {selection.length ? <>
        <ul className="grid min-w-0 divide-y divide-line rounded-[var(--radius-card)] border border-line bg-surface px-3" aria-label="Selected files and upload results">
          {selection.map((file, index) => {
            const result = byIndex.get(index);
            const inFlight = activeUpload.includes(index);
            const canRetry = !inFlight && result?.outcome === "unknown";
            return <li key={`${index}-${file.name}`} className="grid min-w-0 gap-1 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-3">
              <div className="min-w-0">
                <p className="break-all font-medium text-ink">{file.name}</p>
                <p className="text-sm text-muted">{formatBytes(file.size)}</p>
                {result?.message ? <p className="mt-1 break-words text-sm text-body">{result.message}</p> : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge state={inFlight ? "running" : result?.outcome ?? "queued"} />
                {canRetry ? <Button ref={(el) => {
                  if (el) retryButtonsRef.current.set(index, el);
                  else retryButtonsRef.current.delete(index);
                }} size="sm" variant="secondary" disabled={running || disabled} onClick={() => {
                  postUploadFocusRef.current = { kind: "retry", index };
                  void upload([index]);
                }}>Try again</Button> : null}
              </div>
            </li>;
          })}
        </ul>
        {staff && allowsTranscript && !preUploadAudio ? <Field label="Audio transcript (optional)" hint="Plain text, up to 4,000 characters. The transcript has the same access rules as the recording.">
          <Textarea ref={transcriptInput} value={transcript} disabled={running || finished} maxLength={4000} onChange={(event) => setTranscript(event.target.value)} rows={3} />
        </Field> : null}
        {hasQueuedStaffFiles ? (
          <div id={staffCalloutId}>
            <Callout tone="warning" title="Not uploaded yet">
              {queuedIndices.length === 1
                ? `${selection[queuedIndices[0]!]!.name} is selected and waiting for your confirmation. Review the category and visibility, then select the upload button below.`
                : `${queuedIndices.length} files are selected and waiting for your confirmation. Review the category and visibility, then select the upload button below.`}
            </Callout>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {showStaffUploadButton ? <Button ref={uploadButton} leadingIcon={<Upload aria-hidden />}
            aria-describedby={hasQueuedStaffFiles ? staffCalloutId : undefined}
            onClick={() => {
              postUploadFocusRef.current = { kind: "staffConfirm" };
              void upload(queuedIndices);
            }}
            disabled={disabled || !extensions.length} loading={running}>
            {replace
              ? `Upload new version as ${effectiveVisibilityLabel}`
              : `Upload ${queuedIndices.length || selection.length} ${(queuedIndices.length || selection.length) === 1 ? "file" : "files"} as ${effectiveVisibilityLabel}`}
          </Button> : null}
          <Button ref={clearButton} variant="ghost" disabled={running} onClick={() => choose([])}>{finished ? "Clear results" : "Clear selection"}</Button>
        </div>
      </> : null}
      {running ? <div className="grid gap-1">
        <span id={hintId} className="text-sm text-body">Sending and validating selected files…</span>
        <progress className="w-full accent-action" aria-labelledby={hintId} />
      </div> : null}
      <div role="status" aria-live="polite" aria-atomic="true" className={finished ? "text-sm text-body" : "sr-only"}>
        {finished ? (
          <>
            <span>{confirmedCount} of {selection.length} uploads confirmed.</span>
            {finishedDetail ? <span className="sr-only"> {finishedDetail}</span> : null}
          </>
        ) : statusAnnouncement}
      </div>
      <ConfirmDialog
        open={pendingLeaveHref !== null}
        onOpenChange={(open) => { if (!open) setPendingLeaveHref(null); }}
        title="Leave without uploading?"
        description="You have selected files that have not been uploaded yet. Leaving this tab or page will discard your selection."
        confirmLabel="Discard selection and leave"
        cancelLabel="Stay on page"
        destructive
        onConfirm={confirmLeave}
      />
    </div>
  );
}
