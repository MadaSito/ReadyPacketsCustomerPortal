/**
 * Increment 12 — Typed inter-module runtime bridges for `server/modules/onboarding`.
 *
 * Owner: integrations maintainer (`server/modules/onboarding/bridges.ts`).
 *
 * Resolves `deps.services.compliance.policies` and `deps.services.automations` at call time
 * without importing internal files from peer modules, failing closed if a required port is
 * missing in a mounted container.
 */
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import type { UserRole } from "../../../shared/domain.js";
import type {
  EnqueueEmbeddedActionsInput,
  EnqueueEmbeddedActionsResult,
  OnboardingEmbeddedAction,
  PreviewEmbeddedActionsInput,
  PreviewEmbeddedActionsResult,
  ValidateEmbeddedActionsOptions,
  ValidateEmbeddedActionsResult,
} from "../../../shared/onboardingActions.js";
import type { OnboardingSignatureMode } from "../../../shared/onboardingWizard.js";

export type OnboardingPolicyKind = "standard" | "custom_acceptance";
export type OnboardingPolicyContentFormat = "plain_text" | "safe_markdown";

export interface CompliancePolicyChoiceRecord {
  documentPublicId: string;
  policyPublicId: string;
  slug: string;
  title: string;
  kind: OnboardingPolicyKind;
  audience: "all" | "customer";
  active: boolean;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: OnboardingPolicyContentFormat;
  bodyText: string;
  contentHash: string;
  effectiveAt: Date;
  publishedAt: Date;
}

export interface EvaluatePolicySetItemInput {
  policyPublicId: string;
  signatureMode: OnboardingSignatureMode;
  expectedKind?: OnboardingPolicyKind | undefined;
}

export interface EvaluatedPolicySetItem {
  policyPublicId: string;
  available: boolean;
  met: boolean;
  effectiveSignatureMode: OnboardingSignatureMode;
  policy: {
    documentPublicId: string;
    slug: string;
    title: string;
    kind: OnboardingPolicyKind;
    requiresTypedSignature: boolean;
    versionPublicId: string;
    versionNumber: number;
    versionLabel: string;
    contentFormat: OnboardingPolicyContentFormat;
    bodyText: string;
    contentHash: string;
    effectiveAt: Date;
    publishedAt: Date;
  } | null;
}

export interface AcceptOnboardingPolicyInput {
  userId: number;
  actorRole: "customer";
  versionPublicId: string;
  contentHash: string;
  signatureMode: OnboardingSignatureMode;
  signerName?: string | undefined;
  expectedKind?: OnboardingPolicyKind | undefined;
}

export interface AcceptOnboardingPolicyResult {
  acceptancePublicId: string;
  documentPublicId: string;
  versionNumber: number;
  effectiveMethod: "checkbox" | "typed_signature";
  duplicate: boolean;
}

export interface RecordOnboardingDeclineInput {
  userId: number;
  actorRole: "customer";
  versionPublicId: string;
  contentHash: string;
  wizardVersion: number;
  sessionEnded: boolean;
}

export interface RecordOnboardingDeclineResult {
  declinePublicId: string;
  documentPublicId: string;
  versionNumber: number;
  duplicate: boolean;
}

interface CompliancePoliciesPortShape {
  listOnboardingPolicyChoices(opts?: {
    kind?: OnboardingPolicyKind | undefined;
    tx?: DbOrTx | undefined;
    lockShared?: boolean | undefined;
  }): Promise<CompliancePolicyChoiceRecord[]>;
  evaluateUserPolicySet(input: {
    userId: number;
    items: readonly EvaluatePolicySetItemInput[];
    tx?: DbOrTx | undefined;
    lockShared?: boolean | undefined;
  }): Promise<{ items: EvaluatedPolicySetItem[]; expectedSignerName: string | null }>;
  acceptOnboardingInTx(
    tx: Tx,
    input: AcceptOnboardingPolicyInput,
  ): Promise<AcceptOnboardingPolicyResult>;
  recordOnboardingSignatureMismatch(
    actor: { userId: number; role: UserRole },
    versionPublicId: string,
    error: unknown,
  ): Promise<void>;
  recordOnboardingDeclineInTx(
    tx: Tx,
    input: RecordOnboardingDeclineInput,
  ): Promise<RecordOnboardingDeclineResult>;
}

interface AutomationsPortShape {
  validateEmbeddedActions(
    steps: readonly OnboardingEmbeddedAction[],
    opts?: ValidateEmbeddedActionsOptions,
    tx?: DbOrTx,
  ): Promise<ValidateEmbeddedActionsResult>;
  previewEmbeddedActions(
    principal: SessionPrincipal,
    input: PreviewEmbeddedActionsInput,
  ): Promise<PreviewEmbeddedActionsResult>;
  enqueueEmbeddedActions(
    input: EnqueueEmbeddedActionsInput,
    tx: Tx,
  ): Promise<EnqueueEmbeddedActionsResult>;
}

function unavailablePort(port: string): never {
  throw new DomainError(
    "UNAVAILABLE",
    "DEPENDENCY_UNAVAILABLE",
    `Required service (${port}) is temporarily unavailable.`,
  );
}

export function resolveCompliancePoliciesPort(deps: ModuleDeps): CompliancePoliciesPortShape {
  const policies = (
    deps.services as unknown as { compliance?: { policies?: Partial<CompliancePoliciesPortShape> } }
  ).compliance?.policies;
  if (
    !policies ||
    typeof policies.listOnboardingPolicyChoices !== "function" ||
    typeof policies.evaluateUserPolicySet !== "function" ||
    typeof policies.acceptOnboardingInTx !== "function" ||
    typeof policies.recordOnboardingSignatureMismatch !== "function" ||
    typeof policies.recordOnboardingDeclineInTx !== "function"
  ) {
    unavailablePort("compliance.policies");
  }
  return policies as CompliancePoliciesPortShape;
}

export function resolveAutomationsPort(deps: ModuleDeps): AutomationsPortShape {
  const automations = (
    deps.services as unknown as { automations?: Partial<AutomationsPortShape> }
  ).automations;
  if (
    !automations ||
    typeof automations.validateEmbeddedActions !== "function" ||
    typeof automations.previewEmbeddedActions !== "function" ||
    typeof automations.enqueueEmbeddedActions !== "function"
  ) {
    unavailablePort("automations");
  }
  return automations as AutomationsPortShape;
}
