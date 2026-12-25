/**
 * Increment 12 D6 — Typed tRPC bridge for `/admin/onboarding` (`trpc.onboarding.admin.*`
 * and `trpc.compliance.policies.admin.createCustomAcceptance`), backed directly by `AppRouter`.
 *
 * Owner: recovery ops maintainer (`client/src/features/onboarding/admin/api.ts`).
 */
import type {
  OnboardingCanvasLayout,
  OnboardingDraftDefinition,
  OnboardingIssue,
} from "@shared/onboardingWizard";
import { useTRPC } from "@/lib/trpc";

export interface SaveOnboardingDraftInput {
  expectedVersion: number;
  definition: OnboardingDraftDefinition;
  layout?: OnboardingCanvasLayout | null;
}

export interface SaveOnboardingDraftOutput {
  rowVersion: number;
  updatedAt: Date;
  issues: OnboardingIssue[];
  publishable: boolean;
  automationsGloballyEnabled: boolean;
}

export interface PublishOnboardingInput {
  expectedDraftVersion: number;
  changeSummary: string;
  requireRepeat: boolean;
}

export interface PublishOnboardingOutput {
  versionPublicId: string;
  versionNumber: number;
  definitionSha256: string;
  publishedAt: Date;
  headRowVersion: number;
  draftRowVersion: number;
  automationsGloballyEnabled: boolean;
  warnings: OnboardingIssue[];
}

export interface SetOnboardingEnabledInput {
  enabled: boolean;
  expectedHeadVersion: number;
}

export interface SetOnboardingEnabledOutput {
  enabled: boolean;
  firstEnabledAt: Date | null;
  rowVersion: number;
  automationsGloballyEnabled: boolean;
}

export function useOnboardingAdminApi() {
  const trpc = useTRPC();
  return {
    onboarding: trpc.onboarding.admin,
    compliancePoliciesAdmin: trpc.compliance.policies.admin,
  };
}
