/**
 * Increment 12 — Customer Welcome Wizard module (`server/modules/onboarding`).
 *
 * Owner: integrations_engineer.
 *
 * Exposes:
 *  - `port`: `OnboardingPort` (`requiresOnboarding`, `hasPreMfaIntro`) consumed by `identity.transitions`
 *  - `lockHeadForShare(tx)`: shared lock on `onboarding_wizard` head before Policy Centre edits
 *  - `getPolicyWizardUsage(policyPublicId, tx?)`: policy retirement / audience guard check
 *  - `admin`: builder draft, publish, versions, preview, setEnabled, policyOptions
 *  - `runner`: customer welcome wizard `state`, `enter`, `advance`, `goBack`, `decline`
 */
import { and, eq, gte, sql } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError } from "../../core/errors.js";
import type { DbOrTx, ModuleHealth, ModuleLifecycle, SessionPrincipal, Tx } from "../../core/types.js";
import type { UserRole } from "../../../shared/domain.js";
import {
  ONBOARDING_WIZARD_KEY,
  type OnboardingAdminDraftView,
  type OnboardingAdminGetResult,
  type OnboardingCanvasLayout,
  type OnboardingDraftDefinition,
  type OnboardingIssue,
  type OnboardingPolicyOption,
  type OnboardingPolicyWizardUsage,
  type OnboardingPreviewResult,
  type OnboardingRunnerDeclineResult,
  type OnboardingRunnerState,
  type OnboardingVersionDetail,
  type OnboardingVersionListItem,
} from "../../../shared/onboardingWizard.js";
import { users } from "../identity/schema.js";
import type { OnboardingPort } from "../identity/transitions.js";
import {
  onboardingProgress,
  onboardingWizard,
  onboardingWizardDraft,
  onboardingWizardVersions,
} from "./schema.js";

export interface OnboardingAdminService {
  get(principal: SessionPrincipal): Promise<OnboardingAdminGetResult>;
  saveDraft(
    principal: SessionPrincipal,
    input: {
      expectedVersion: number;
      definition: OnboardingDraftDefinition;
      layout?: OnboardingCanvasLayout | null;
    },
  ): Promise<{
    rowVersion: number;
    updatedAt: Date;
    issues: OnboardingIssue[];
    publishable: boolean;
    automationsGloballyEnabled: boolean;
  }>;
  resetDraft(
    principal: SessionPrincipal,
    input: { expectedVersion: number; fromVersionPublicId?: string },
  ): Promise<OnboardingAdminDraftView & { automationsGloballyEnabled: boolean }>;
  publish(
    principal: SessionPrincipal,
    input: { expectedDraftVersion: number; changeSummary: string; requireRepeat: boolean },
  ): Promise<{
    versionPublicId: string;
    versionNumber: number;
    definitionSha256: string;
    publishedAt: Date;
    headRowVersion: number;
    draftRowVersion: number;
    automationsGloballyEnabled: boolean;
    warnings: OnboardingIssue[];
  }>;
  setEnabled(
    principal: SessionPrincipal,
    input: { enabled: boolean; expectedHeadVersion: number },
  ): Promise<{
    enabled: boolean;
    firstEnabledAt: Date | null;
    rowVersion: number;
    automationsGloballyEnabled: boolean;
  }>;
  listVersions(
    principal: SessionPrincipal,
    input?: { limit?: number },
  ): Promise<{ versions: OnboardingVersionListItem[] }>;
  getVersion(
    principal: SessionPrincipal,
    input: { versionPublicId: string },
  ): Promise<OnboardingVersionDetail>;
  preview(
    principal: SessionPrincipal,
    input: { definition: OnboardingDraftDefinition },
  ): Promise<OnboardingPreviewResult>;
  policyOptions(
    principal: SessionPrincipal,
    input?: { kind?: "standard" | "custom_acceptance" },
  ): Promise<{ choices: OnboardingPolicyOption[] }>;
}

export interface OnboardingRunnerService {
  state(principal: SessionPrincipal): Promise<OnboardingRunnerState>;
  enter(
    principal: SessionPrincipal,
    input?: {
      wizardVersionPublicId?: string;
      stepKey?: string;
      expectedRowVersion?: number;
    },
  ): Promise<OnboardingRunnerState>;
  advance(
    principal: SessionPrincipal,
    input: {
      wizardVersionPublicId: string;
      stepKey: string;
      expectedRowVersion: number;
      policyVersionPublicId?: string;
      contentHash?: string;
      signerName?: string;
    },
  ): Promise<OnboardingRunnerState>;
  goBack(
    principal: SessionPrincipal,
    input: {
      wizardVersionPublicId: string;
      stepKey: string;
      expectedRowVersion: number;
    },
  ): Promise<OnboardingRunnerState>;
  decline(
    principal: SessionPrincipal,
    input: {
      wizardVersionPublicId: string;
      stepKey: string;
      expectedRowVersion: number;
      policyVersionPublicId: string;
      contentHash: string;
    },
  ): Promise<OnboardingRunnerDeclineResult>;
}

export interface OnboardingModule extends ModuleLifecycle {
  readonly port: OnboardingPort;
  lockHeadForShare(tx: Tx): Promise<void>;
  getPolicyWizardUsage(policyPublicId: string, tx?: DbOrTx): Promise<OnboardingPolicyWizardUsage>;
  readonly admin: OnboardingAdminService;
  readonly runner: OnboardingRunnerService;
}

const notImplementedYet = (name: string): never => {
  throw new DomainError(
    "UNAVAILABLE",
    "ONBOARDING_NOT_READY",
    `Welcome wizard operation (${name}) is not available yet.`,
  );
};

export function createOnboardingModule(deps: ModuleDeps): OnboardingModule {
  async function loadActiveRequirement(
    userId: number,
    tx?: DbOrTx,
    opts?: { userCreatedAt?: Date },
  ): Promise<{ required: boolean; hasMfaStep: boolean }> {
    if (deps.config.onboardingDisabled === true) {
      return { required: false, hasMfaStep: false };
    }
    const db = tx ?? deps.db;
    const [headRow] = await db
      .select({
        enabled: onboardingWizard.enabled,
        firstEnabledAt: onboardingWizard.firstEnabledAt,
        currentVersionId: onboardingWizard.currentVersionId,
        lastRequireRepeatVersion: onboardingWizard.lastRequireRepeatVersion,
        versionId: onboardingWizardVersions.id,
        versionNumber: onboardingWizardVersions.versionNumber,
        definition: onboardingWizardVersions.definition,
      })
      .from(onboardingWizard)
      .leftJoin(
        onboardingWizardVersions,
        eq(onboardingWizardVersions.id, onboardingWizard.currentVersionId),
      )
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .limit(1);

    if (!headRow || headRow.enabled !== true || !headRow.currentVersionId || !headRow.versionId || !headRow.definition) {
      return { required: false, hasMfaStep: false };
    }

    const definition = headRow.definition;
    if (definition.audience === "new_customers") {
      if (!headRow.firstEnabledAt) {
        return { required: false, hasMfaStep: false };
      }
      let createdAt = opts?.userCreatedAt;
      if (!createdAt) {
        const [userRow] = await db
          .select({ createdAt: users.createdAt })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        if (!userRow) {
          return { required: false, hasMfaStep: false };
        }
        createdAt = userRow.createdAt;
      }
      if (createdAt.getTime() < headRow.firstEnabledAt.getTime()) {
        return { required: false, hasMfaStep: false };
      }
    }

    const repeatFloor = Math.max(headRow.lastRequireRepeatVersion, 1);
    const [completed] = await db
      .select({ id: onboardingProgress.id })
      .from(onboardingProgress)
      .where(
        and(
          eq(onboardingProgress.userId, userId),
          eq(onboardingProgress.state, "completed"),
          gte(onboardingProgress.versionNumber, repeatFloor),
        ),
      )
      .limit(1);

    if (completed) {
      return { required: false, hasMfaStep: false };
    }

    const hasMfaStep = Array.isArray(definition.steps) && definition.steps.some((step) => step.type === "mfa");
    return { required: true, hasMfaStep: hasMfaStep === true };
  }

  const port: OnboardingPort = {
    async requiresOnboarding(
      userId: number,
      role: UserRole,
      tx?: DbOrTx,
      opts?: { userCreatedAt?: Date },
    ): Promise<boolean> {
      if (role !== "customer") return false;
      const res = await loadActiveRequirement(userId, tx, opts);
      return res.required === true;
    },
    async hasPreMfaIntro(userId: number, tx?: DbOrTx): Promise<boolean> {
      const res = await loadActiveRequirement(userId, tx);
      return res.required === true && res.hasMfaStep === true;
    },
  };

  async function lockHeadForShare(tx: Tx): Promise<void> {
    await tx
      .select({ id: onboardingWizard.id })
      .from(onboardingWizard)
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .for("share");
  }

  async function getPolicyWizardUsage(
    policyPublicId: string,
    tx?: DbOrTx,
  ): Promise<OnboardingPolicyWizardUsage> {
    const db = tx ?? deps.db;
    const [row] = await db
      .select({
        wizardId: onboardingWizard.id,
        enabled: onboardingWizard.enabled,
        currentVersionId: onboardingWizard.currentVersionId,
        publishedVersionNumber: onboardingWizardVersions.versionNumber,
        publishedDefinition: onboardingWizardVersions.definition,
        draftDefinition: onboardingWizardDraft.definition,
      })
      .from(onboardingWizard)
      .leftJoin(
        onboardingWizardVersions,
        eq(onboardingWizardVersions.id, onboardingWizard.currentVersionId),
      )
      .leftJoin(onboardingWizardDraft, eq(onboardingWizardDraft.wizardId, onboardingWizard.id))
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .limit(1);

    if (!row) {
      return {
        usedByEnabledPublished: false,
        usedByDisabledPublished: false,
        publishedVersionNumber: null,
        usedByDraft: false,
        stepLabels: [],
      };
    }

    const stepLabels: string[] = [];
    let usedInPublished = false;
    if (row.publishedDefinition && Array.isArray(row.publishedDefinition.steps)) {
      row.publishedDefinition.steps.forEach((step, idx) => {
        if (
          (step.type === "policy" || step.type === "custom_acceptance") &&
          step.policyPublicId === policyPublicId
        ) {
          usedInPublished = true;
          stepLabels.push(`Published v${row.publishedVersionNumber ?? 1} step ${idx + 1} (${step.key})`);
        }
      });
    }

    let usedByDraft = false;
    if (row.draftDefinition && Array.isArray(row.draftDefinition.steps)) {
      row.draftDefinition.steps.forEach((step, idx) => {
        if (
          (step.type === "policy" || step.type === "custom_acceptance") &&
          step.policyPublicId === policyPublicId
        ) {
          usedByDraft = true;
          stepLabels.push(`Draft step ${idx + 1} (${step.key || "unnamed"})`);
        }
      });
    }

    return {
      usedByEnabledPublished: usedInPublished && row.enabled === true,
      usedByDisabledPublished: usedInPublished && row.enabled !== true,
      publishedVersionNumber: usedInPublished ? (row.publishedVersionNumber ?? null) : null,
      usedByDraft,
      stepLabels,
    };
  }

  const admin: OnboardingAdminService = {
    get: async () => notImplementedYet("admin.get"),
    saveDraft: async () => notImplementedYet("admin.saveDraft"),
    resetDraft: async () => notImplementedYet("admin.resetDraft"),
    publish: async () => notImplementedYet("admin.publish"),
    setEnabled: async () => notImplementedYet("admin.setEnabled"),
    listVersions: async () => notImplementedYet("admin.listVersions"),
    getVersion: async () => notImplementedYet("admin.getVersion"),
    preview: async () => notImplementedYet("admin.preview"),
    policyOptions: async () => notImplementedYet("admin.policyOptions"),
  };

  const runner: OnboardingRunnerService = {
    state: async () => notImplementedYet("runner.state"),
    enter: async () => notImplementedYet("runner.enter"),
    advance: async () => notImplementedYet("runner.advance"),
    goBack: async () => notImplementedYet("runner.goBack"),
    decline: async () => notImplementedYet("runner.decline"),
  };

  return {
    port,
    lockHeadForShare,
    getPolicyWizardUsage,
    admin,
    runner,
    init() {
      if (deps.config.onboardingDisabled) {
        deps.logger.warn("onboarding: ONBOARDING_DISABLED=1 break-glass active; welcome wizard gate bypassed");
      }
    },
    async health(): Promise<ModuleHealth[]> {
      const checkedAt = deps.clock.now();
      try {
        await deps.db.execute(sql`SELECT 1 FROM onboarding_wizard LIMIT 1`);
        return [
          {
            component: "onboarding.db",
            state: "ok",
            summary: "Welcome wizard tables reachable.",
            checkedAt,
          },
        ];
      } catch {
        return [
          {
            component: "onboarding.db",
            state: "failing",
            summary: "Welcome wizard tables unreachable.",
            checkedAt,
          },
        ];
      }
    },
  };
}
