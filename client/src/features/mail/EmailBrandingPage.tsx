/**
 * /admin/email-branding — E-mail branding administration (Increment 14, D6 / A4 / A5 / A6).
 *
 * Applies the ReadyPackets logo, brand colours, font stack, and footer to every outgoing
 * e-mail message. Designed and tested against WCAG 2.2 AA across 320 px viewports, 400% zoom,
 * keyboard-only navigation, and light and dark themes.
 */
import { BRAND, MAIL_BRAND_LOGO_PATHS } from "@shared/brand";
import {
  contrastRatio,
  MAIL_BRANDING_DEFAULT,
  mailAccentIssue,
  type MailBranding,
} from "@shared/mailBranding";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { Link, useLocation } from "wouter";
import { MailPreviewFrame } from "@/lib/mailPreview";
import { RateLimitCountdown } from "@/lib/RateLimitCountdown";
import { assetUrl } from "@/lib/runtime";
import { errorMessage } from "@/lib/trpc";
import {
  Badge,
  Breadcrumbs,
  Button,
  Callout,
  Card,
  Checkbox,
  ConfirmDialog,
  ErrorState,
  Field,
  Input,
  isStepUpRequired,
  PageHeader,
  RadioGroup,
  SegmentedControl,
  Skeleton,
  StepUpCancelledError,
  Switch,
  useStepUp,
  useToast,
  type RadioOption,
  type SegmentedOption,
} from "@/ui";
import { useMailClient, useMailTRPC } from "./api";
import {
  areMailBrandingEqual,
  EMAIL_DELIVERY_PATH,
  MAIL_SETTING_KEYS,
  readBrandingSetting,
  validateMailBrandingDraft,
  type MailBrandingFieldErrors,
  type MailBrandingFieldKey,
  type MailBrandingPreviewResult,
  type MailBrandingSample,
} from "./model";

const PREVIEW_DEBOUNCE_MS = 250;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

const SAMPLE_OPTIONS: readonly SegmentedOption<MailBrandingSample>[] = [
  { value: "notice", label: "Notice" },
  { value: "button", label: "Action button" },
  { value: "long", label: "Long update" },
];

type PreviewWidthOption = "360" | "640";
const WIDTH_OPTIONS: readonly SegmentedOption<PreviewWidthOption>[] = [
  { value: "360", label: "Phone (360 px)" },
  { value: "640", label: "Desktop (640 px)" },
];

function initialPreviewWidth(): PreviewWidthOption {
  if (typeof window === "undefined") return "640";
  if (typeof window.innerWidth === "number" && window.innerWidth > 0) {
    return window.innerWidth < 768 ? "360" : "640";
  }
  if (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(max-width: 767.98px)").matches
  ) {
    return "360";
  }
  return "640";
}

const FIELD_SUMMARY_LABELS: Record<MailBrandingFieldKey, string> = {
  accentColor: "Accent colour",
  supportEmail: "Support e-mail address",
  footerNote: "Footer note",
};

const FIELD_ORDER: readonly MailBrandingFieldKey[] = [
  "accentColor",
  "supportEmail",
  "footerNote",
];

export const EMAIL_BRANDING_FONT_NOTE =
  "Gmail and Outlook do not load web fonts and will display Arial or Helvetica in place of Inter.";

export default function EmailBrandingPage() {
  const mailTrpc = useMailTRPC();
  const mailClient = useMailClient();
  const queryClient = useQueryClient();
  const stepUp = useStepUp();
  const toast = useToast();
  const [, navigate] = useLocation();

  const uid = useId().replace(/:/g, "");
  const enabledSwitchId = `branding-enabled-${uid}`;
  const accentFieldId = `branding-accent-${uid}`;
  const colorPickerId = `branding-accent-swatch-${uid}`;
  const supportEmailFieldId = `branding-support-email-${uid}`;
  const footerNoteFieldId = `branding-footer-note-${uid}`;
  const footerNoteCountId = `${footerNoteFieldId}-count`;
  const previewHeadingId = `branding-preview-heading-${uid}`;

  const accentInputRef = useRef<HTMLInputElement | null>(null);
  const supportEmailInputRef = useRef<HTMLInputElement | null>(null);
  const footerNoteInputRef = useRef<HTMLInputElement | null>(null);
  const discardReturnFocusRef = useRef<HTMLElement | null>(null);
  const lastContrastStateRef = useRef<"pass" | "fail" | "invalid" | null>(null);

  const settingsQuery = useQuery(mailTrpc.platformSettingsList.queryOptions());
  const brandingSetting = useMemo(
    () => readBrandingSetting(settingsQuery.data ?? []),
    [settingsQuery.data],
  );

  const [draftState, setDraftState] = useState<{
    values: MailBranding;
    baseValues: MailBranding;
    baseVersion: number;
  } | null>(null);
  const [submittedErrors, setSubmittedErrors] = useState<MailBrandingFieldErrors>({});
  const [formBannerError, setFormBannerError] = useState<string | null>(null);
  const [politeAnnouncement, setPoliteAnnouncement] = useState("");
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [testError, setTestError] = useState<unknown>(null);
  const [testQueuedNotice, setTestQueuedNotice] = useState<string | null>(null);

  const [sample, setSample] = useState<MailBrandingSample>("button");
  const [previewWidth, setPreviewWidth] = useState<PreviewWidthOption>(initialPreviewWidth);
  const [darkFraming, setDarkFraming] = useState(false);
  const [previewResult, setPreviewResult] = useState<MailBrandingPreviewResult | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<unknown>(null);
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);
  const hasLoadedInitialPreviewRef = useRef(false);
  const previewSeqRef = useRef(0);

  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [resetDialogVersion, setResetDialogVersion] = useState<number | null>(null);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const [pendingNavHref, setPendingNavHref] = useState<string | null>(null);

  const latestVersion = brandingSetting.row?.version ?? 0;
  const currentValues = draftState ? draftState.values : brandingSetting.value;
  const isDirty =
    draftState !== null &&
    (!areMailBrandingEqual(draftState.values, draftState.baseValues) ||
      latestVersion !== draftState.baseVersion);
  const hasUpstreamVersionChange =
    draftState !== null && latestVersion !== draftState.baseVersion;

  // Live accent colour contrast and validation feedback
  const trimmedAccent = currentValues.accentColor.trim();
  const liveAccentIssue = mailAccentIssue(trimmedAccent);
  const accentContrast = contrastRatio(trimmedAccent, "#FFFFFF");
  const validPickerHex =
    trimmedAccent.length === 7 && HEX_COLOR_RE.test(trimmedAccent)
      ? trimmedAccent.toUpperCase()
      : MAIL_BRANDING_DEFAULT.accentColor;

  const contrastBucket: "pass" | "fail" | "invalid" = !Number.isFinite(accentContrast)
    ? "invalid"
    : accentContrast >= 4.5
      ? "pass"
      : "fail";
  const contrastSummaryText = !Number.isFinite(accentContrast)
    ? "Contrast against white: enter a six-digit hex colour (#RRGGBB)"
    : accentContrast >= 4.5
      ? `Contrast against white: ${accentContrast.toFixed(2)}:1 (meets 4.5:1 minimum)`
      : `Contrast against white: ${accentContrast.toFixed(2)}:1 (below 4.5:1 minimum)`;

  useEffect(() => {
    if (lastContrastStateRef.current === null) {
      lastContrastStateRef.current = contrastBucket;
      return;
    }
    if (lastContrastStateRef.current === contrastBucket) return;
    const timer = window.setTimeout(() => {
      if (lastContrastStateRef.current === contrastBucket) return;
      lastContrastStateRef.current = contrastBucket;
      setPoliteAnnouncement(contrastSummaryText);
    }, 700);
    return () => window.clearTimeout(timer);
  }, [contrastBucket, contrastSummaryText]);

  const activeFieldErrors: MailBrandingFieldErrors = {
    accentColor: liveAccentIssue ?? submittedErrors.accentColor,
    supportEmail: submittedErrors.supportEmail,
    footerNote: submittedErrors.footerNote,
  };

  const summaryItems = useMemo(() => {
    const fieldIds: Record<MailBrandingFieldKey, string> = {
      accentColor: accentFieldId,
      supportEmail: supportEmailFieldId,
      footerNote: footerNoteFieldId,
    };
    return FIELD_ORDER.flatMap((key) => {
      const message = submittedErrors[key];
      return message
        ? [{ key, id: fieldIds[key], label: FIELD_SUMMARY_LABELS[key], message }]
        : [];
    });
  }, [accentFieldId, footerNoteFieldId, submittedErrors, supportEmailFieldId]);

  const focusField = useCallback((key: MailBrandingFieldKey) => {
    const target =
      key === "accentColor"
        ? accentInputRef.current
        : key === "supportEmail"
          ? supportEmailInputRef.current
          : footerNoteInputRef.current;
    target?.focus();
  }, []);

  const updateDraft = useCallback(
    (patch: Partial<MailBranding>, clearField?: MailBrandingFieldKey) => {
      setDraftState((prev) => {
        const base = prev ?? {
          values: brandingSetting.value,
          baseValues: brandingSetting.value,
          baseVersion: latestVersion,
        };
        return {
          ...base,
          values: { ...base.values, ...patch },
        };
      });
      setFormBannerError(null);
      if (clearField) {
        setSubmittedErrors((prev) => {
          if (!prev[clearField]) return prev;
          const next = { ...prev };
          delete next[clearField];
          return next;
        });
      }
    },
    [brandingSetting.value, latestVersion],
  );

  // Warn before closing tab or navigating away with unsaved branding edits.
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    if (!isDirty) return;
    const onDocumentClick = (event: globalThis.MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest("a[href]");
      if (!anchor) return;
      const rawHref = anchor.getAttribute("href");
      if (!rawHref || rawHref.charAt(0) === "#" || anchor.getAttribute("target") === "_blank") {
        return;
      }
      let resolved: URL;
      try {
        resolved = new URL(rawHref, window.location.origin);
      } catch {
        return;
      }
      if (resolved.origin !== window.location.origin) return;
      const destination = `${resolved.pathname}${resolved.search}${resolved.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (destination === current) return;
      event.preventDefault();
      event.stopPropagation();
      setPendingNavHref(destination);
    };
    document.addEventListener("click", onDocumentClick, true);
    return () => document.removeEventListener("click", onDocumentClick, true);
  }, [isDirty]);

  // Debounced server preview for valid candidate branding settings.
  const validatedForPreview = useMemo(
    () => validateMailBrandingDraft(currentValues),
    [currentValues],
  );
  const previewBrandingKey = validatedForPreview.ok
    ? JSON.stringify(validatedForPreview.value)
    : null;

  useEffect(() => {
    if (!settingsQuery.data || !previewBrandingKey || !validatedForPreview.ok) return;
    const parsedBranding = validatedForPreview.value;
    const seq = ++previewSeqRef.current;
    const delay = hasLoadedInitialPreviewRef.current ? PREVIEW_DEBOUNCE_MS : 0;

    const timer = window.setTimeout(() => {
      setPreviewLoading(true);
      setPreviewError(null);
      mailClient
        .previewBranding({ branding: parsedBranding, sample })
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          hasLoadedInitialPreviewRef.current = true;
          setPreviewResult(res);
          setPreviewLoading(false);
        })
        .catch((err) => {
          if (previewSeqRef.current !== seq) return;
          setPreviewLoading(false);
          setPreviewError(err);
        });
    }, delay);

    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(settingsQuery.data), previewBrandingKey, sample, previewRefreshNonce]);

  const refreshSettings = async () => {
    await queryClient.invalidateQueries({ queryKey: mailTrpc.platformSettingsList.queryKey() });
  };

  const handleRequestPreviewRefresh = useCallback(() => {
    setPreviewRefreshNonce((n) => n + 1);
  }, []);

  const handleVerifyForPreview = async () => {
    try {
      await stepUp.request({ reason: "Loading the e-mail branding preview requires verification." });
      setPreviewError(null);
      setPreviewRefreshNonce((n) => n + 1);
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setPreviewError(err);
    }
  };

  const handleResetAccentColor = () => {
    updateDraft({ accentColor: MAIL_BRANDING_DEFAULT.accentColor }, "accentColor");
    setPoliteAnnouncement(`Accent colour reset to ${MAIL_BRANDING_DEFAULT.accentColor}.`);
  };

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    setFormBannerError(null);
    const check = validateMailBrandingDraft(currentValues);
    if (!check.ok) {
      setSubmittedErrors(check.errors);
      const firstInvalid = FIELD_ORDER.find((key) => Boolean(check.errors[key]));
      if (firstInvalid) focusField(firstInvalid);
      return;
    }

    const pinnedExpectedVersion = draftState?.baseVersion ?? latestVersion;
    setSubmittedErrors({});
    setSaving(true);
    try {
      await stepUp.run(
        async () => {
          await mailClient.updatePlatformSetting({
            key: MAIL_SETTING_KEYS.branding,
            expectedVersion: pinnedExpectedVersion,
            value: check.value,
          });
        },
        { reason: "Updating outgoing e-mail branding requires verification." },
      );
      setDraftState(null);
      await refreshSettings();
      setPreviewRefreshNonce((n) => n + 1);
      setPoliteAnnouncement("E-mail branding saved.");
      toast.show({
        tone: "success",
        title: "E-mail branding saved",
        description: "Outgoing e-mail messages now use the updated branding settings.",
      });
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      void refreshSettings();
      setFormBannerError(errorMessage(err, "E-mail branding settings could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmResetDefaults = async () => {
    const pinnedResetVersion = resetDialogVersion ?? latestVersion;
    setResetDialogOpen(false);
    setResetDialogVersion(null);
    setFormBannerError(null);
    setSubmittedErrors({});
    setResetting(true);
    try {
      await stepUp.run(
        async () => {
          await mailClient.updatePlatformSetting({
            key: MAIL_SETTING_KEYS.branding,
            expectedVersion: pinnedResetVersion,
            value: { ...MAIL_BRANDING_DEFAULT },
          });
        },
        { reason: "Resetting outgoing e-mail branding to defaults requires verification." },
      );
      setDraftState(null);
      await refreshSettings();
      setPreviewRefreshNonce((n) => n + 1);
      setPoliteAnnouncement("Reset all e-mail branding settings to brand defaults.");
      toast.show({
        tone: "success",
        title: "Reset to brand defaults",
        description: "Outgoing e-mail branding has been restored to the ReadyPackets defaults.",
      });
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      void refreshSettings();
      setFormBannerError(errorMessage(err, "Could not reset e-mail branding to defaults."));
    } finally {
      setResetting(false);
    }
  };

  const handleConfirmDiscard = () => {
    discardReturnFocusRef.current =
      typeof document !== "undefined" ? document.getElementById(enabledSwitchId) : null;
    setDraftState(null);
    setSubmittedErrors({});
    setFormBannerError(null);
    setPoliteAnnouncement("Discarded unsaved e-mail branding changes.");
  };

  const handleConfirmLeavePage = () => {
    const target = pendingNavHref;
    setPendingNavHref(null);
    setDraftState(null);
    setSubmittedErrors({});
    if (target) {
      navigate(target);
    }
  };

  const handleSendTest = async () => {
    setSendingTest(true);
    setTestError(null);
    setTestQueuedNotice(null);
    try {
      await stepUp.run(
        () => mailClient.sendBrandingTest({ sample }),
        { reason: "Sending a branding test e-mail requires verification." },
      );
      const message =
        "Queued a test e-mail ([TEST] ReadyPackets e-mail branding) to your verified account address using the saved branding.";
      setTestQueuedNotice(message);
      setPoliteAnnouncement(message);
      toast.show({
        tone: "success",
        title: "Test e-mail queued",
        description: "Queued using your saved e-mail branding settings.",
      });
    } catch (err) {
      if (err instanceof StepUpCancelledError) return;
      setTestError(err);
    } finally {
      setSendingTest(false);
    }
  };

  const headerStyleOptions: readonly RadioOption[] = useMemo(
    () => [
      {
        value: "navy",
        label: "Dark navy header",
        description: (
          <span className="mt-1 block">
            <span className="block">
              Navy band (#0D1B2A) with the light-on-dark ReadyPackets lockup; holds contrast in light and dark mail apps.
            </span>
            <span className="mt-2.5 flex max-w-full items-center justify-center rounded-[var(--radius-control)] border border-line bg-[#0D1B2A] px-3 py-2.5">
              <img
                src={assetUrl(MAIL_BRAND_LOGO_PATHS.dark)}
                alt=""
                width={200}
                height={60}
                className="h-auto max-h-11 w-auto max-w-full object-contain"
              />
            </span>
          </span>
        ),
      },
      {
        value: "light",
        label: "Light white header",
        description: (
          <span className="mt-1 block">
            <span className="block">
              White band (#FFFFFF) with the dark-on-light ReadyPackets lockup and a 3 px teal rule (#20A090).
            </span>
            <span className="mt-2.5 flex max-w-full items-center justify-center rounded-[var(--radius-control)] border border-line border-b-[3px] border-b-[#20A090] bg-[#FFFFFF] px-3 py-2.5">
              <img
                src={assetUrl(MAIL_BRAND_LOGO_PATHS.light)}
                alt=""
                width={200}
                height={60}
                className="h-auto max-h-11 w-auto max-w-full object-contain"
              />
            </span>
          </span>
        ),
      },
    ],
    [],
  );

  const logoDeliveryOptions: readonly RadioOption[] = useMemo(
    () => [
      {
        value: "linked",
        label: "Link from portal",
        description:
          "Smallest message size; mail apps that load remote images fetch a shared versioned URL from the portal, which can disclose IP and app details.",
      },
      {
        value: "embedded",
        label: "Attach inline (CID)",
        description:
          "Displays immediately without a network request to the portal, while adding about 15 KB to each HTML message.",
      },
      {
        value: "none",
        label: "Wordmark text only",
        description:
          "Sends no image file and makes no network request; renders ReadyPackets as styled header text.",
      },
    ],
    [],
  );

  const fontOptions: readonly RadioOption[] = useMemo(
    () => [
      {
        value: "brand",
        label: "Brand font stack (Inter)",
        description:
          "Uses Inter where supported, falling back to Helvetica Neue, Helvetica, and Arial.",
      },
      {
        value: "system",
        label: "System sans-serif stack",
        description:
          "Uses Helvetica Neue, Helvetica, and Arial in every mail app with no web font rules.",
      },
    ],
    [],
  );

  if (settingsQuery.isLoading) {
    return (
      <>
        <PageHeader
          title="E-mail branding"
          description="Apply the ReadyPackets logo, brand colours, font, and footer to every outgoing e-mail message."
        />
        <div className="space-y-4">
          <Skeleton className="h-32 w-full rounded-[var(--radius-card)]" />
          <Skeleton className="h-96 w-full rounded-[var(--radius-card)]" />
        </div>
      </>
    );
  }

  if (settingsQuery.isError) {
    return (
      <>
        <PageHeader
          title="E-mail branding"
          description="Apply the ReadyPackets logo, brand colours, font, and footer to every outgoing e-mail message."
        />
        <ErrorState
          title="Could not load e-mail branding settings"
          error={settingsQuery.error}
          onRetry={() => void settingsQuery.refetch()}
        />
      </>
    );
  }

  const savedEnabled = brandingSetting.value.enabled;

  return (
    <>
      <PageHeader
        breadcrumbs={
          <Breadcrumbs
            items={[
              { label: "Console", href: "/admin" },
              { label: "E-mail branding" },
            ]}
          />
        }
        title="E-mail branding"
        description="Apply the ReadyPackets logo, brand colours, font, and footer to every outgoing e-mail message."
        meta={
          <Badge
            tone={savedEnabled ? "success" : "neutral"}
            icon={
              savedEnabled ? (
                <CheckCircle2 className="size-3.5" aria-hidden="true" />
              ) : (
                <AlertTriangle className="size-3.5" aria-hidden="true" />
              )
            }
          >
            {savedEnabled ? "Branding on" : "Branding off"}
          </Badge>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="secondary" size="sm">
              <Link href={EMAIL_DELIVERY_PATH}>E-mail delivery</Link>
            </Button>
            <Button asChild variant="secondary" size="sm">
              <Link href="/admin/email-templates">E-mail templates</Link>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              leadingIcon={<Send className="size-4" aria-hidden="true" />}
              loading={sendingTest}
              onClick={() => void handleSendTest()}
            >
              Send a test to me
            </Button>
          </div>
        }
      />

      <div className="sr-only" role="status" aria-live="polite">
        {politeAnnouncement}
      </div>

      <div className="flex min-w-0 flex-col gap-6">
        {brandingSetting.invalidStored ? (
          <Callout
            tone="warning"
            live="polite"
            title="Stored branding settings need attention"
          >
            The stored e-mail branding record could not be parsed, so outgoing mail is falling back
            until you save valid settings below.
          </Callout>
        ) : null}

        {hasUpstreamVersionChange ? (
          <Callout tone="warning" live="polite" title="Settings changed in another session">
            Another administrator updated e-mail branding while you were editing. Discard changes to
            load the latest saved settings before editing again.
          </Callout>
        ) : isDirty ? (
          <Callout tone="info" live="polite">
            You have unsaved e-mail branding changes. Test messages use your saved branding until
            you save changes.
          </Callout>
        ) : null}

        {testQueuedNotice ? (
          <Callout tone="success" live="polite" title="Test e-mail queued">
            {testQueuedNotice}
          </Callout>
        ) : null}

        {testError ? (
          <Callout
            tone="danger"
            live="polite"
            title="Could not send test e-mail"
          >
            <div className="space-y-1">
              <p>{errorMessage(testError, "The test e-mail could not be queued.")}</p>
              <RateLimitCountdown error={testError} />
            </div>
          </Callout>
        ) : null}

        {formBannerError ? (
          <Callout tone="danger" live="polite" title="Could not save e-mail branding">
            {formBannerError}
          </Callout>
        ) : null}

        {summaryItems.length > 0 ? (
          <Callout
            tone="danger"
            live="polite"
            title="Fix the highlighted branding settings before saving"
          >
            <ul className="list-disc space-y-1 pl-5">
              {summaryItems.map((item) => (
                <li key={item.key}>
                  <a
                    href={`#${item.id}`}
                    onClick={(event: ReactMouseEvent<HTMLAnchorElement>) => {
                      event.preventDefault();
                      focusField(item.key);
                    }}
                    className="font-medium underline underline-offset-2 hover:text-ink"
                  >
                    {item.label}: {item.message}
                  </a>
                </li>
              ))}
            </ul>
          </Callout>
        ) : null}

        <div className="grid grid-cols-1 gap-6 min-[1360px]:grid-cols-[minmax(0,1fr)_45rem]">
          <form
            noValidate
            onSubmit={(event) => void handleSave(event)}
            aria-label="E-mail branding settings"
            className="min-w-0 space-y-6"
          >
            <Card
              title="Company branding"
              description="Control whether outgoing messages are wrapped in the ReadyPackets shell."
            >
              <div className="space-y-4">
                <Switch
                  id={enabledSwitchId}
                  label="Brand outgoing e-mails"
                  description="Wrap every customer and staff message in the ReadyPackets header, button style, and footer. Turn off only as a temporary break-glass fallback to send unstyled HTML."
                  checked={currentValues.enabled}
                  onCheckedChange={(checked) => updateDraft({ enabled: checked })}
                />
                {!currentValues.enabled ? (
                  <Callout tone="warning" live="polite" title="Branding is turned off in this draft">
                    Saving with this switch off sends bare message HTML without the ReadyPackets
                    header, accent styling, or footer.
                  </Callout>
                ) : null}
              </div>
            </Card>

            <Card
              title="Header and logo"
              description="Choose the header band appearance and how the ReadyPackets logo is delivered."
            >
              <div className="space-y-6">
                <RadioGroup
                  legend="Header style"
                  variant="cards"
                  value={currentValues.headerStyle}
                  onValueChange={(value) => {
                    if (value === "navy" || value === "light") {
                      updateDraft({ headerStyle: value });
                    }
                  }}
                  options={headerStyleOptions}
                />

                <RadioGroup
                  legend="Logo delivery"
                  variant="cards"
                  value={currentValues.logoDelivery}
                  onValueChange={(value) => {
                    if (value === "linked" || value === "embedded" || value === "none") {
                      updateDraft({ logoDelivery: value });
                    }
                  }}
                  options={logoDeliveryOptions}
                />
              </div>
            </Card>

            <Card
              title="Accent colour"
              description="Applied to call-to-action buttons under white text and body links on a white card."
            >
              <div className="space-y-4">
                <div className="flex flex-wrap items-end gap-3">
                  <Field
                    id={accentFieldId}
                    label="Accent colour"
                    required
                    hint="Six-digit hex colour (#RRGGBB) with at least 4.5:1 contrast against white (#FFFFFF)."
                    error={activeFieldErrors.accentColor}
                    className="min-w-0 flex-[1_1_14rem]"
                  >
                    <Input
                      ref={accentInputRef}
                      value={currentValues.accentColor}
                      onChange={(event) =>
                        updateDraft({ accentColor: event.target.value }, "accentColor")
                      }
                      maxLength={7}
                      spellCheck={false}
                      autoComplete="off"
                      className="font-mono uppercase"
                    />
                  </Field>

                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor={colorPickerId}
                      className="inline-flex min-h-11 items-center"
                    >
                      <span className="sr-only">Choose accent colour swatch</span>
                      <input
                        id={colorPickerId}
                        type="color"
                        value={validPickerHex}
                        onChange={(event) =>
                          updateDraft(
                            { accentColor: event.target.value.toUpperCase() },
                            "accentColor",
                          )
                        }
                        className="h-11 w-14 cursor-pointer rounded-[var(--radius-control)] border border-control-border bg-surface p-1"
                      />
                    </label>

                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      leadingIcon={<RotateCcw className="size-4" aria-hidden="true" />}
                      onClick={handleResetAccentColor}
                    >
                      Reset to brand colour
                    </Button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {Number.isFinite(accentContrast) ? (
                    <Badge
                      tone={accentContrast >= 4.5 ? "success" : "danger"}
                      icon={
                        accentContrast >= 4.5 ? (
                          <CheckCircle2 className="size-3.5" aria-hidden="true" />
                        ) : (
                          <AlertTriangle className="size-3.5" aria-hidden="true" />
                        )
                      }
                    >
                      {contrastSummaryText}
                    </Badge>
                  ) : (
                    <Badge
                      tone="warning"
                      icon={<AlertTriangle className="size-3.5" aria-hidden="true" />}
                    >
                      {contrastSummaryText}
                    </Badge>
                  )}
                </div>
              </div>
            </Card>

            <Card
              title="Typography"
              description="Configure the e-mail font stack and optional portal-hosted Inter web font."
            >
              <div className="space-y-5">
                <RadioGroup
                  legend="Body and heading font"
                  variant="cards"
                  value={currentValues.fontFamily}
                  onValueChange={(value) => {
                    if (value === "brand" || value === "system") {
                      updateDraft({ fontFamily: value });
                    }
                  }}
                  options={fontOptions}
                />

                <Checkbox
                  label="Load Inter from the portal for mail apps that support it"
                  description="Includes @font-face rules served from the portal when Brand font stack is selected. Mail apps that fetch remote fonts can disclose IP and app details; turn off to avoid font requests."
                  checked={currentValues.loadWebFont}
                  disabled={currentValues.fontFamily !== "brand"}
                  onCheckedChange={(checked) => updateDraft({ loadWebFont: checked })}
                />
              </div>
            </Card>

            <Card
              title="Footer"
              description={`${BRAND.companyLegalName} and the copyright line always appear in branded footers.`}
            >
              <div className="space-y-5">
                <Checkbox
                  label="Show company tagline"
                  description={`Includes "${BRAND.tagline}" in the footer and plain-text signature.`}
                  checked={currentValues.showTagline}
                  onCheckedChange={(checked) => updateDraft({ showTagline: checked })}
                />

                <Checkbox
                  label="Show customer portal link"
                  description="Includes a link to the canonical portal address in the footer and plain-text signature."
                  checked={currentValues.showPortalLink}
                  onCheckedChange={(checked) => updateDraft({ showPortalLink: checked })}
                />

                <Field
                  id={supportEmailFieldId}
                  label="Support e-mail address"
                  hint="Optional contact address shown as a mailto link in the footer (up to 254 characters)."
                  error={activeFieldErrors.supportEmail}
                >
                  <Input
                    ref={supportEmailInputRef}
                    type="email"
                    value={currentValues.supportEmail}
                    onChange={(event) =>
                      updateDraft({ supportEmail: event.target.value }, "supportEmail")
                    }
                    maxLength={254}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="support@example.com"
                  />
                </Field>

                <Field
                  id={footerNoteFieldId}
                  label="Footer note"
                  labelAside={
                    <span id={footerNoteCountId} className="text-xs tabular-nums text-muted">
                      {`${currentValues.footerNote.length} / 300`}
                    </span>
                  }
                  hint="Optional single-line note shown above the copyright line (up to 300 characters)."
                  error={activeFieldErrors.footerNote}
                >
                  <Input
                    ref={footerNoteInputRef}
                    value={currentValues.footerNote}
                    aria-describedby={[
                      `${footerNoteFieldId}-hint`,
                      footerNoteCountId,
                      activeFieldErrors.footerNote ? `${footerNoteFieldId}-error` : undefined,
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onChange={(event) => {
                      const nextNote = event.target.value.replace(/[\r\n]+/g, " ");
                      const prevLen = currentValues.footerNote.length;
                      updateDraft({ footerNote: nextNote }, "footerNote");
                      if (prevLen < 280 && nextNote.length >= 280) {
                        setPoliteAnnouncement(
                          `Footer note near 300-character limit: ${300 - nextNote.length} characters remaining.`,
                        );
                      }
                    }}
                    maxLength={300}
                    autoComplete="off"
                  />
                </Field>
              </div>
            </Card>

            <Card>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    loading={saving}
                    leadingIcon={<ShieldCheck className="size-4" aria-hidden="true" />}
                  >
                    Save changes
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={!isDirty || saving}
                    onClick={() => {
                      discardReturnFocusRef.current = null;
                      setDiscardDialogOpen(true);
                    }}
                  >
                    Discard changes
                  </Button>
                </div>

                <Button
                  type="button"
                  variant="secondary"
                  loading={resetting}
                  disabled={saving}
                  onClick={() => {
                    setResetDialogVersion(latestVersion);
                    setResetDialogOpen(true);
                  }}
                >
                  Reset all to brand defaults
                </Button>
              </div>
            </Card>
          </form>

          <section
            aria-labelledby={previewHeadingId}
            className="min-w-0 space-y-6 min-[1360px]:self-start [@media(min-width:1360px)_and_(min-height:64rem)]:sticky [@media(min-width:1360px)_and_(min-height:64rem)]:top-20 [@media(min-width:1360px)_and_(min-height:64rem)]:max-h-[calc(100vh-6rem)] [@media(min-width:1360px)_and_(min-height:64rem)]:overflow-y-auto"
          >
            <Card className="min-w-0">
              <div className="min-w-0 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 id={previewHeadingId} className="text-base font-semibold text-ink">
                    Live preview
                  </h2>
                  <p className="mt-0.5 text-sm text-muted">
                    Sandboxed server preview reflecting your current form selections.
                  </p>
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  leadingIcon={<RefreshCw className="size-4" aria-hidden="true" />}
                  loading={previewLoading}
                  disabled={!validatedForPreview.ok}
                  onClick={handleRequestPreviewRefresh}
                >
                  Refresh preview
                </Button>
              </div>

              <div className="flex flex-wrap items-end gap-3">
                <SegmentedControl
                  label="Sample message"
                  showLabel
                  size="sm"
                  options={SAMPLE_OPTIONS}
                  value={sample}
                  onValueChange={setSample}
                />

                <SegmentedControl
                  label="Preview width"
                  showLabel
                  size="sm"
                  options={WIDTH_OPTIONS}
                  value={previewWidth}
                  onValueChange={setPreviewWidth}
                />
              </div>

              <Switch
                label="Dark background framing"
                description="Frames the preview against a dark backdrop to inspect header and card contrast."
                checked={darkFraming}
                onCheckedChange={setDarkFraming}
              />

              {!validatedForPreview.ok ? (
                <Callout tone="warning" live="polite">
                  Enter valid field values to update the live preview.
                </Callout>
              ) : null}

              {previewError !== null ? (
                isStepUpRequired(previewError) ? (
                  <Callout tone="info" live="polite" title="Verification required for live preview">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span>Confirm your password and authentication code to load the live preview.</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        leadingIcon={<ShieldCheck className="size-4" aria-hidden="true" />}
                        onClick={() => void handleVerifyForPreview()}
                      >
                        Verify identity
                      </Button>
                    </div>
                  </Callout>
                ) : (
                  <Callout tone="danger" live="polite" title="Preview unavailable">
                    {errorMessage(previewError, "Preview could not be generated.")}
                  </Callout>
                )
              ) : null}

              <MailPreviewFrame
                title="Live e-mail branding preview"
                previewId={previewResult?.previewId ?? null}
                text={previewResult?.text || "No plain-text preview yet."}
                height="lg"
                frameWidthPx={previewWidth === "360" ? 360 : 640}
                darkFraming={darkFraming}
                loading={previewLoading}
                onRefresh={handleRequestPreviewRefresh}
                helperNote={EMAIL_BRANDING_FONT_NOTE}
              />
              </div>
            </Card>
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={resetDialogOpen}
        onOpenChange={setResetDialogOpen}
        title="Reset all to brand defaults?"
        description="This saves the default ReadyPackets e-mail branding (dark navy header, linked logo, #137568 accent colour, Inter font, tagline and portal link enabled, and empty support address and footer note) for outgoing messages."
        confirmLabel="Reset to brand defaults"
        onConfirm={() => void handleConfirmResetDefaults()}
      />

      <ConfirmDialog
        open={discardDialogOpen}
        onOpenChange={setDiscardDialogOpen}
        title="Discard unsaved changes?"
        description="Your unsaved e-mail branding edits will be lost and the form will revert to the last saved settings."
        confirmLabel="Discard changes"
        cancelLabel="Keep editing"
        destructive
        returnFocusRef={discardReturnFocusRef}
        onConfirm={handleConfirmDiscard}
      />

      <ConfirmDialog
        open={pendingNavHref !== null}
        onOpenChange={(open) => {
          if (!open) setPendingNavHref(null);
        }}
        title="Leave without saving?"
        description="You have unsaved e-mail branding changes. Leaving this page will discard them."
        confirmLabel="Leave page"
        cancelLabel="Stay on page"
        destructive
        onConfirm={handleConfirmLeavePage}
      />
    </>
  );
}
