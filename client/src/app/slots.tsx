/**
 * Slots filled by other features' shell components (lazy, so the shell never blocks on them and a failing
 * slot never breaks navigation). Features never import each other; only the app composes them.
 */
import { Component, Suspense, lazy, type ReactNode } from "react";
import type { OnboardingStepActionsSlotProps } from "@shared/onboardingActions";
import type { PhaseSlotName, PhaseSlotRenderer } from "@/ui/phases";

class SlotBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function slot(node: ReactNode) {
  return (
    <SlotBoundary>
      <Suspense fallback={null}>{node}</Suspense>
    </SlotBoundary>
  );
}

const NotificationBellPopover = lazy(() => import("@/features/engagement/shell").then((m) => ({ default: m.NotificationBellPopover })));
const GlobalSearchBox = lazy(() => import("@/features/engagement/shell").then((m) => ({ default: m.GlobalSearchBox })));
/**
 * The consent banner is optional: resolved via glob so the shell builds before (or without) the
 * integrations feature shipping `consent.tsx`. Missing module → the slot renders nothing.
 */
type ConsentModule = { AnalyticsConsentSlot: () => ReactNode };
const consentLoaders = import.meta.glob<ConsentModule>("../features/integrations/consent.tsx");
const consentLoader = Object.values(consentLoaders)[0];
const AnalyticsConsentSlotImpl = consentLoader ? lazy(() => consentLoader().then((m) => ({ default: m.AnalyticsConsentSlot }))) : null;

export function NotificationSlot({ area }: { area: "customer" | "console" }) {
  return slot(<NotificationBellPopover area={area} />);
}
export function GlobalSearchSlot({ className }: { className?: string }) {
  return slot(<GlobalSearchBox className={className} />);
}
/**
 * "Sign in with SSO" (identity feature). Optional like the consent banner: missing module or a failure renders
 * nothing, and the identity component itself renders nothing unless SSO is configured and enabled.
 */
type SsoModule = { SsoSignInButton: (props: { next?: string }) => ReactNode };
const ssoLoaders = import.meta.glob<SsoModule>("../features/identity/sso/index.tsx");
const ssoLoader = Object.values(ssoLoaders)[0];
const SsoSignInImpl = ssoLoader ? lazy(() => ssoLoader().then((m) => ({ default: m.SsoSignInButton }))) : null;

export function SsoSignInSlot({ next }: { next?: string }) {
  return SsoSignInImpl ? slot(<SsoSignInImpl next={next} />) : null;
}
export function AnalyticsConsentSlot() {
  return AnalyticsConsentSlotImpl ? slot(<AnalyticsConsentSlotImpl />) : null;
}

/**
 * Optional increment-04 slots, resolved by glob so the shell builds before (or without) the owning feature.
 * Missing module or a thrown error renders nothing.
 */
function optionalSlot<P extends object>(loaders: Record<string, () => Promise<Record<string, unknown>>>, exportName: string) {
  const loader = Object.values(loaders)[0];
  if (!loader) return null;
  return lazy(() => loader().then((m) => ({ default: m[exportName] as (props: P) => ReactNode })));
}
const CookieConsentImpl = optionalSlot<object>(import.meta.glob<Record<string, unknown>>("../features/platform/consent/CookieConsent.tsx"), "CookieConsent");
const CustomerMaintenanceImpl = optionalSlot<object>(import.meta.glob<Record<string, unknown>>("../features/jobs/CustomerMaintenanceBanner.tsx"), "CustomerMaintenanceBanner");
const CartBadgeImpl = optionalSlot<object>(import.meta.glob<Record<string, unknown>>("../features/cart/CartBadge.tsx"), "CartBadge");

/** Cookie banner + preference centre (platform). Rendered first in every layout so it is first in tab order. */
export function CookieConsentSlot() {
  return CookieConsentImpl ? slot(<CookieConsentImpl />) : null;
}
/** Customer maintenance notice (jobs, decision 6): sign-in/register pages and the console shell. */
export function CustomerMaintenanceSlot() {
  return CustomerMaintenanceImpl ? slot(<CustomerMaintenanceImpl />) : null;
}
/** Cart item count next to the Cart navigation entry (cart feature). */
export function CartBadgeSlot() {
  return CartBadgeImpl ? slot(<CartBadgeImpl />) : null;
}

/**
 * Increment 06 D13: required-policy remediation forms (compliance feature) on the identity-owned /accept-policy
 * transition screen. The host page owns the h1 and an always-visible Sign out, so a failing slot cannot trap the user.
 */
const PolicyRemediationImpl = optionalSlot<object>(
  import.meta.glob<Record<string, unknown>>("../features/compliance/policyUpdates/PolicyEnforcementPrompt.tsx"),
  "PolicyEnforcementRemediation",
);
export function PolicyRemediationSlot() {
  return PolicyRemediationImpl ? slot(<PolicyRemediationImpl />) : null;
}


/**
 * Increment 12 (D2): the authenticator-app enrolment panel (auth feature) for the welcome wizard's `/welcome`
 * screen: QR code, code confirmation and recovery codes through assurance's unchanged procedures. `onComplete`
 * runs after the codes are acknowledged. A failing slot renders nothing, so the host keeps Sign out and a link to
 * the standalone `/mfa/enrol` page visible.
 */
const MfaEnrolmentImpl = optionalSlot<{ onComplete: () => void | Promise<void>; showHeading?: boolean }>(
  import.meta.glob<Record<string, unknown>>("../features/auth/components/MfaEnrolmentPanel.tsx"),
  "MfaEnrolmentPanel",
);
export function MfaEnrolmentSlot({ onComplete, showHeading }: { onComplete: () => void | Promise<void>; showHeading?: boolean }) {
  return MfaEnrolmentImpl ? slot(<MfaEnrolmentImpl onComplete={onComplete} {...(showHeading !== undefined ? { showHeading } : {})} />) : null;
}

/**
 * Increment 07 package A: feature-owned regions of the shared phase form (see `@/ui/phases/slotTypes`).
 * - Phase actions (SIEM maintainer, D5): `features/automations/phaseSlots.tsx` → `PhaseActionsSlot`, value = `stageActions`
 *   without `webhookTargetKey` (preserve unknown keys).
 * - Webhook selector (integrations maintainer, D7): `features/integrations/phaseSlots.tsx` → `PhaseWebhookSlot`,
 *   value = `stageActions.webhookTargetKey` (string | null).
 * - File sync (portable ops maintainer, D12): `features/storage/phaseSlots.tsx` → `PhaseFileSyncSlot`,
 *   value = `{ folders, fileSync }` of the stage.
 * Missing module: the slot renders nothing and the phase form shows a neutral "not available" note.
 */
type AnySlot = (props: Record<string, unknown>) => ReactNode;
const phaseSlotImpls: Record<PhaseSlotName, ReturnType<typeof optionalSlot<Record<string, unknown>>>> = {
  actions: optionalSlot(import.meta.glob<Record<string, unknown>>("../features/automations/phaseSlots.tsx"), "PhaseActionsSlot"),
  webhook: optionalSlot(import.meta.glob<Record<string, unknown>>("../features/integrations/phaseSlots.tsx"), "PhaseWebhookSlot"),
  fileSync: optionalSlot(import.meta.glob<Record<string, unknown>>("../features/storage/phaseSlots.tsx"), "PhaseFileSyncSlot"),
};
/** True when the owning feature ships the slot module (the form shows a note otherwise). */
export function hasPhaseSlot(name: PhaseSlotName): boolean {
  return phaseSlotImpls[name] !== null;
}
/** Renders one phase-form slot; props follow `PhaseSlotProps` from `@/ui/phases/slotTypes`. */
export function PhaseFormSlot({ name, ...props }: { name: PhaseSlotName } & Record<string, unknown>) {
  const Impl = phaseSlotImpls[name] as unknown as AnySlot | null;
  return Impl ? slot(<Impl {...props} />) : null;
}
/** Pass to `<PhaseEditor slots={PHASE_FORM_SLOTS} />` (orders' workflow designer). */
export const PHASE_FORM_SLOTS: PhaseSlotRenderer = {
  has: hasPhaseSlot,
  render: (name, props) => <PhaseFormSlot name={name} {...(props as unknown as Record<string, unknown>)} />,
};

/**
 * Increment 12 (D4): Automation Centre action picker/editor embedded in the Welcome Wizard builder
 * (`features/automations/onboardingSlots.tsx` → `OnboardingStepActionsSlot`).
 */
const OnboardingStepActionsImpl = optionalSlot<OnboardingStepActionsSlotProps>(
  import.meta.glob<Record<string, unknown>>("../features/automations/onboardingSlots.tsx"),
  "OnboardingStepActionsSlot",
);
export function hasOnboardingStepActionsSlot(): boolean {
  return OnboardingStepActionsImpl !== null;
}
export function OnboardingStepActionsSlot(props: OnboardingStepActionsSlotProps) {
  return OnboardingStepActionsImpl ? slot(<OnboardingStepActionsImpl {...props} />) : null;
}

