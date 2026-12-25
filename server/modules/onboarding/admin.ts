/**
 * Increment 12 (D1, D4, D5, D6, D8) — Admin builder service (`services.onboarding.admin`).
 *
 * Owner: integrations maintainer (`server/modules/onboarding/admin.ts`).
 *
 * Enforces:
 *  - In-transaction actor session & capability verification (`onboarding.manage`).
 *  - Fresh persisted step-up inside `tx` on `publish` and `setEnabled` (Security Ruling 2 & 3).
 *  - Deadlock-free lock order: `users` -> `sessions` -> `onboarding_wizard` (`FOR UPDATE` / `FOR SHARE`)
 *    -> `onboarding_wizard_draft` (`FOR UPDATE`) -> `policy_documents` / `policy_versions` (`FOR SHARE`).
 *  - Canonical SHA-256 hashing over published definitions and monotonic `last_require_repeat_version`.
 *  - Inert `preview` resolving live policy text and dry-run `automations.previewEmbeddedActions`
 *    with zero database mutations, zero acceptances, zero jobs, and zero audit side effects.
 */
import { createHash } from "node:crypto";
import { count, desc, eq, inArray, sql } from "drizzle-orm";
import { roleHasCapability } from "../../../shared/capabilities.js";
import {
  BLANK_ONBOARDING_DRAFT,
  countCustomerVisibleSteps,
  ONBOARDING_WIZARD_KEY,
  onboardingDefinitionSchema,
  pruneOnboardingLayout,
  PUBLIC_ID_PATTERN,
  validateOnboardingDraft,
  type OnboardingAdminDraftView,
  type OnboardingAdminGetResult,
  type OnboardingCanvasLayout,
  type OnboardingDefinition,
  type OnboardingDraftDefinition,
  type OnboardingIssue,
  type OnboardingPolicyOption,
  type OnboardingPreviewAutomationItem,
  type OnboardingPreviewResult,
  type OnboardingPreviewScreen,
  type OnboardingPublishedVersionSummary,
  type OnboardingVersionCounts,
  type OnboardingVersionDetail,
  type OnboardingVersionListItem,
} from "../../../shared/onboardingWizard.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import { currentCorrelation } from "../jobs/queue.js";
import {
  resolveAutomationsPort,
  resolveCompliancePoliciesPort,
  type CompliancePolicyChoiceRecord,
} from "./bridges.js";
import type { OnboardingAdminService } from "./index.js";
import {
  onboardingProgress,
  onboardingWizard,
  onboardingWizardDraft,
  onboardingWizardVersions,
} from "./schema.js";

const DEFAULT_EMBEDDED_TRIGGER_KEY = "onboarding.step_completed";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function mapChoiceToOption(choice: CompliancePolicyChoiceRecord): OnboardingPolicyOption {
  return {
    policyPublicId: choice.policyPublicId,
    slug: choice.slug,
    title: choice.title,
    kind: choice.kind,
    audience: choice.audience,
    active: choice.active,
    requiresAcceptance: choice.requiresAcceptance,
    requiresTypedSignature: choice.requiresTypedSignature,
    publishedVersion: {
      versionPublicId: choice.versionPublicId,
      versionNumber: choice.versionNumber,
      versionLabel: choice.versionLabel,
      contentFormat: choice.contentFormat,
      contentHash: choice.contentHash,
      effectiveAt: choice.effectiveAt,
    },
  };
}

function toVersionSummary(
  row: typeof onboardingWizardVersions.$inferSelect,
): OnboardingPublishedVersionSummary {
  return {
    versionPublicId: row.publicId,
    versionNumber: row.versionNumber,
    welcomeTitle: row.definition.welcomeTitle,
    audience: row.definition.audience,
    definitionSha256: row.definitionSha256,
    changeSummary: row.changeSummary,
    requireRepeat: row.requireRepeat,
    publishedAt: row.publishedAt,
  };
}

export function createOnboardingAdminService(deps: ModuleDeps): OnboardingAdminService {
  const { db, clock, audit } = deps;

  async function verifyAdminActorInTx(
    principal: SessionPrincipal,
    tx: Tx,
    opts?: { requireStepUp?: boolean },
  ): Promise<void> {
    const sessions = deps.services.identity?.sessions;
    if (!sessions || typeof sessions.assertCurrent !== "function") {
      throw forbidden("ACTOR_UNVERIFIABLE");
    }
    const current = await sessions.assertCurrent(principal, tx, { lock: "share" });
    if (current.pendingSteps.length > 0) {
      throw forbidden("NO_FULL_SESSION");
    }
    if (current.role !== "admin" || !roleHasCapability(current.role, "onboarding.manage")) {
      throw forbidden("ROLE_NOT_PERMITTED");
    }
    if (opts?.requireStepUp) {
      const stepUpAt = current.stepUpAt?.getTime();
      if (stepUpAt === undefined || clock.now().getTime() - stepUpAt > STEP_UP_MAX_AGE_MS) {
        throw new DomainError(
          "STEP_UP_REQUIRED",
          "STEP_UP_REQUIRED",
          "Confirm your identity to continue.",
          { capability: "onboarding.manage" },
        );
      }
    }
  }

  async function ensureSingletonRowsInTx(
    tx: Tx,
    lockMode: "share" | "update",
  ): Promise<{
    head: typeof onboardingWizard.$inferSelect;
    draft: typeof onboardingWizardDraft.$inferSelect;
  }> {
    const now = clock.now();
    const [existingHead] = await tx
      .select({ id: onboardingWizard.id })
      .from(onboardingWizard)
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .limit(1);

    if (!existingHead) {
      await tx
        .insert(onboardingWizard)
        .values({
          publicId: ulid(now.getTime()),
          wizardKey: ONBOARDING_WIZARD_KEY,
          enabled: false,
          firstEnabledAt: null,
          currentVersionId: null,
          lastRequireRepeatVersion: 0,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        })
        .onDuplicateKeyUpdate({ set: { id: sql`${onboardingWizard.id}` } });
    }

    const [head] = await tx
      .select()
      .from(onboardingWizard)
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .limit(1)
      .for(lockMode);
    if (!head) {
      throw new Error("ONBOARDING_WIZARD_HEAD_MISSING");
    }

    const [existingDraft] = await tx
      .select({ id: onboardingWizardDraft.id })
      .from(onboardingWizardDraft)
      .where(eq(onboardingWizardDraft.wizardId, head.id))
      .limit(1);

    if (!existingDraft) {
      await tx
        .insert(onboardingWizardDraft)
        .values({
          publicId: ulid(now.getTime()),
          wizardId: head.id,
          baseVersionId: null,
          definition: BLANK_ONBOARDING_DRAFT,
          layout: null,
          updatedByUserId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        })
        .onDuplicateKeyUpdate({ set: { id: sql`${onboardingWizardDraft.id}` } });
    }

    const [draft] = await tx
      .select()
      .from(onboardingWizardDraft)
      .where(eq(onboardingWizardDraft.wizardId, head.id))
      .limit(1)
      .for(lockMode === "update" ? "update" : "share");
    if (!draft) {
      throw new Error("ONBOARDING_WIZARD_DRAFT_MISSING");
    }

    return { head, draft };
  }

  async function evaluateDefinitionIssues(
    definition: OnboardingDraftDefinition,
    opts?: {
      tx?: DbOrTx;
      lockPoliciesShared?: boolean;
      checkLiveDependencies?: boolean;
      tolerateValidatorFailure?: boolean;
    },
  ): Promise<{
    issues: OnboardingIssue[];
    publishable: boolean;
    automationsGloballyEnabled: boolean;
    normalizedDefinition: OnboardingDraftDefinition;
    choicesByPublicId: Map<string, CompliancePolicyChoiceRecord>;
  }> {
    const issues: OnboardingIssue[] = [...validateOnboardingDraft(definition)];
    const compliancePolicies = resolveCompliancePoliciesPort(deps);
    const automationsPort = resolveAutomationsPort(deps);

    const choices = await compliancePolicies.listOnboardingPolicyChoices({
      tx: opts?.tx,
      lockShared: opts?.lockPoliciesShared,
    });
    const choicesByPublicId = new Map(choices.map((c) => [c.policyPublicId, c]));

    let automationsGloballyEnabled = true;
    let probedEngineSwitch = false;
    const normalizedSteps = [...definition.steps];

    for (let idx = 0; idx < definition.steps.length; idx += 1) {
      const step = definition.steps[idx]!;
      const basePath = `steps.${idx}`;

      if (step.type === "policy" || step.type === "custom_acceptance") {
        const policyId = step.policyPublicId.trim();
        if (PUBLIC_ID_PATTERN.test(policyId)) {
          const choice = choicesByPublicId.get(policyId);
          const expectedKind = step.type === "custom_acceptance" ? "custom_acceptance" : "standard";
          if (!choice) {
            issues.push({
              severity: "error",
              code: "POLICY_UNAVAILABLE",
              path: `${basePath}.policyPublicId`,
              message:
                "Selected policy is missing, retired, unpublished, or restricted to staff.",
            });
          } else if (choice.kind !== expectedKind) {
            issues.push({
              severity: "error",
              code: "POLICY_KIND_MISMATCH",
              path: `${basePath}.policyPublicId`,
              message:
                expectedKind === "custom_acceptance"
                  ? "This step must reference a custom acceptance policy."
                  : "This step must reference a standard Policy Centre policy.",
            });
          }
        }
      } else if (step.type === "automation" && step.actions.length > 0) {
        try {
          const checkResult = await automationsPort.validateEmbeddedActions(
            step.actions,
            {
              triggerKey: DEFAULT_EMBEDDED_TRIGGER_KEY,
              checkLiveDependencies: opts?.checkLiveDependencies ?? true,
            },
            opts?.tx,
          );
          automationsGloballyEnabled = checkResult.engineEnabled;
          probedEngineSwitch = true;

          for (const actionIssue of checkResult.issues) {
            const fieldSuffix = actionIssue.field ? `.${actionIssue.field}` : "";
            issues.push({
              severity: "error",
              code: "AUTOMATION_ACTION_INVALID",
              path: `${basePath}.actions.${actionIssue.actionIndex}${fieldSuffix}`,
              message: actionIssue.message,
            });
          }
          if (checkResult.valid && checkResult.normalizedSteps.length > 0) {
            normalizedSteps[idx] = {
              ...step,
              actions: [...checkResult.normalizedSteps],
            };
          }
        } catch (err) {
          if (!opts?.tolerateValidatorFailure) {
            throw err;
          }
          automationsGloballyEnabled = false;
          probedEngineSwitch = true;
          issues.push({
            severity: "error",
            code: "AUTOMATION_ACTION_INVALID",
            path: `${basePath}.actions`,
            message: "Automation validation is temporarily unavailable.",
          });
        }
      }
    }

    if (!probedEngineSwitch) {
      try {
        const probe = await automationsPort.validateEmbeddedActions(
          [],
          { triggerKey: DEFAULT_EMBEDDED_TRIGGER_KEY, checkLiveDependencies: false },
          opts?.tx,
        );
        automationsGloballyEnabled = probe.engineEnabled;
      } catch (err) {
        if (!opts?.tolerateValidatorFailure) {
          throw err;
        }
        automationsGloballyEnabled = false;
      }
    }

    const hasAutomationSteps = definition.steps.some((s) => s.type === "automation");
    if (hasAutomationSteps && !automationsGloballyEnabled) {
      issues.push({
        severity: "warning",
        code: "AUTOMATIONS_ENGINE_DISABLED",
        path: "steps",
        message:
          "Automation Centre is currently turned off. Wizard automation steps will be skipped until it is turned on.",
      });
    }

    const normalizedDefinition: OnboardingDraftDefinition = {
      ...definition,
      steps: normalizedSteps,
    };

    const strictParsed = onboardingDefinitionSchema.safeParse(normalizedDefinition);
    if (!strictParsed.success && !issues.some((i) => i.severity === "error")) {
      for (const zodIssue of strictParsed.error.issues) {
        issues.push({
          severity: "error",
          code: "INVALID_STEP_KEY",
          path: zodIssue.path.map(String).join(".") || "steps",
          message: zodIssue.message,
        });
      }
    }

    const publishable = !issues.some((issue) => issue.severity === "error") && strictParsed.success;
    return {
      issues,
      publishable,
      automationsGloballyEnabled,
      normalizedDefinition,
      choicesByPublicId,
    };
  }

  async function computeCountsByVersionIds(
    versionIds: readonly number[],
  ): Promise<Map<number, OnboardingVersionCounts>> {
    const map = new Map<number, OnboardingVersionCounts>();
    if (versionIds.length === 0) return map;

    for (const id of versionIds) {
      map.set(id, { started: 0, inProgress: 0, completed: 0, declined: 0 });
    }

    const rows = await db
      .select({
        versionId: onboardingProgress.versionId,
        state: onboardingProgress.state,
        total: count(),
      })
      .from(onboardingProgress)
      .where(inArray(onboardingProgress.versionId, [...versionIds]))
      .groupBy(onboardingProgress.versionId, onboardingProgress.state);

    for (const row of rows) {
      const entry = map.get(row.versionId) ?? {
        started: 0,
        inProgress: 0,
        completed: 0,
        declined: 0,
      };
      const n = row.total ?? 0;
      entry.started += n;
      if (row.state === "in_progress") entry.inProgress += n;
      else if (row.state === "completed") entry.completed += n;
      else if (row.state === "declined") entry.declined += n;
      map.set(row.versionId, entry);
    }

    return map;
  }

  return {
    async get(principal): Promise<OnboardingAdminGetResult> {
      const state = await db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
        const { head, draft } = await ensureSingletonRowsInTx(tx, "share");

        let currentVersion: OnboardingPublishedVersionSummary | null = null;
        if (head.currentVersionId) {
          const [verRow] = await tx
            .select()
            .from(onboardingWizardVersions)
            .where(eq(onboardingWizardVersions.id, head.currentVersionId))
            .limit(1);
          if (verRow) {
            currentVersion = toVersionSummary(verRow);
          }
        }

        let baseVersionNumber: number | null = null;
        if (draft.baseVersionId) {
          const [baseVer] = await tx
            .select({ versionNumber: onboardingWizardVersions.versionNumber })
            .from(onboardingWizardVersions)
            .where(eq(onboardingWizardVersions.id, draft.baseVersionId))
            .limit(1);
          baseVersionNumber = baseVer?.versionNumber ?? null;
        }

        const evalRes = await evaluateDefinitionIssues(draft.definition, {
          tx,
          checkLiveDependencies: true,
          tolerateValidatorFailure: true,
        });

        return {
          head: {
            enabled: head.enabled,
            firstEnabledAt: head.firstEnabledAt,
            rowVersion: head.rowVersion,
            lastRequireRepeatVersion: head.lastRequireRepeatVersion,
            currentVersion,
          },
          draft: {
            definition: draft.definition,
            layout: draft.layout ?? null,
            baseVersionNumber,
            rowVersion: draft.rowVersion,
            updatedAt: draft.updatedByUserId !== null || draft.rowVersion > 1 ? draft.updatedAt : null,
            issues: evalRes.issues,
            publishable: evalRes.publishable,
          },
          automationsGloballyEnabled: evalRes.automationsGloballyEnabled,
          onboardingDisabledByHost: deps.config.onboardingDisabled === true,
        };
      });

      return state;
    },

    async saveDraft(principal, input) {
      return db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
        const { draft } = await ensureSingletonRowsInTx(tx, "update");

        if (draft.rowVersion !== input.expectedVersion) {
          throw conflict(
            "ONBOARDING_DRAFT_CONFLICT",
            "Another administrator saved a newer draft. Reload to view the latest changes.",
          );
        }

        const evalRes = await evaluateDefinitionIssues(input.definition, {
          tx,
          checkLiveDependencies: true,
        });
        const prunedLayout =
          input.layout === undefined
            ? pruneOnboardingLayout(draft.layout, evalRes.normalizedDefinition)
            : pruneOnboardingLayout(input.layout, evalRes.normalizedDefinition);

        const now = clock.now();
        const nextRowVersion = draft.rowVersion + 1;
        await tx
          .update(onboardingWizardDraft)
          .set({
            definition: evalRes.normalizedDefinition,
            layout: prunedLayout,
            updatedByUserId: principal.userId,
            rowVersion: nextRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingWizardDraft.id, draft.id));

        await audit.record(
          {
            category: "admin",
            eventName: "onboarding.wizard.draft_saved",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "onboarding_wizard", id: draft.wizardId, publicId: draft.publicId },
            correlationId: currentCorrelation(ulid(now.getTime())),
            attributes: {
              draft_row_version: nextRowVersion,
              publishable: evalRes.publishable,
            },
            safeCounts: {
              steps: evalRes.normalizedDefinition.steps.length,
              issues: evalRes.issues.length,
            },
          },
          tx,
        );

        return {
          rowVersion: nextRowVersion,
          updatedAt: now,
          issues: evalRes.issues,
          publishable: evalRes.publishable,
          automationsGloballyEnabled: evalRes.automationsGloballyEnabled,
        };
      });
    },

    async resetDraft(principal, input): Promise<OnboardingAdminDraftView & { automationsGloballyEnabled: boolean }> {
      return db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
        const { head, draft } = await ensureSingletonRowsInTx(tx, "update");

        if (draft.rowVersion !== input.expectedVersion) {
          throw conflict(
            "ONBOARDING_DRAFT_CONFLICT",
            "Another administrator saved a newer draft. Reload to view the latest changes.",
          );
        }

        let sourceRow: typeof onboardingWizardVersions.$inferSelect | undefined;
        if (input.fromVersionPublicId) {
          const [found] = await tx
            .select()
            .from(onboardingWizardVersions)
            .where(eq(onboardingWizardVersions.publicId, input.fromVersionPublicId))
            .limit(1);
          if (!found || found.wizardId !== head.id) {
            throw notFound("ONBOARDING_VERSION_NOT_FOUND");
          }
          sourceRow = found;
        } else if (head.currentVersionId) {
          const [found] = await tx
            .select()
            .from(onboardingWizardVersions)
            .where(eq(onboardingWizardVersions.id, head.currentVersionId))
            .limit(1);
          sourceRow = found;
        }

        const nextDefinition: OnboardingDraftDefinition = sourceRow
          ? (sourceRow.definition as OnboardingDraftDefinition)
          : BLANK_ONBOARDING_DRAFT;
        const nextLayout: OnboardingCanvasLayout | null = sourceRow
          ? pruneOnboardingLayout(sourceRow.layout, nextDefinition)
          : null;

        const evalRes = await evaluateDefinitionIssues(nextDefinition, {
          tx,
          checkLiveDependencies: true,
        });

        const now = clock.now();
        const nextRowVersion = draft.rowVersion + 1;
        await tx
          .update(onboardingWizardDraft)
          .set({
            baseVersionId: sourceRow?.id ?? null,
            definition: nextDefinition,
            layout: nextLayout,
            updatedByUserId: principal.userId,
            rowVersion: nextRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingWizardDraft.id, draft.id));

        await audit.record(
          {
            category: "admin",
            eventName: "onboarding.wizard.draft_saved",
            action: "update",
            outcome: "completed",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "onboarding_wizard", id: head.id, publicId: draft.publicId },
            correlationId: currentCorrelation(ulid(now.getTime())),
            attributes: {
              draft_row_version: nextRowVersion,
              publishable: evalRes.publishable,
            },
            safeCounts: {
              steps: nextDefinition.steps.length,
              issues: evalRes.issues.length,
            },
          },
          tx,
        );

        return {
          definition: nextDefinition,
          layout: nextLayout,
          baseVersionNumber: sourceRow?.versionNumber ?? null,
          rowVersion: nextRowVersion,
          updatedAt: now,
          issues: evalRes.issues,
          publishable: evalRes.publishable,
          automationsGloballyEnabled: evalRes.automationsGloballyEnabled,
        };
      });
    },

    async publish(principal, input) {
      return db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx, { requireStepUp: true });
        const { head, draft } = await ensureSingletonRowsInTx(tx, "update");

        if (draft.rowVersion !== input.expectedDraftVersion) {
          throw conflict(
            "ONBOARDING_DRAFT_CONFLICT",
            "The draft changed since you opened Publish. Review the latest draft before publishing.",
          );
        }

        const evalRes = await evaluateDefinitionIssues(draft.definition, {
          tx,
          lockPoliciesShared: true,
          checkLiveDependencies: true,
        });
        const errorIssues = evalRes.issues.filter((i) => i.severity === "error");
        const strictParsed = onboardingDefinitionSchema.safeParse(evalRes.normalizedDefinition);
        if (errorIssues.length > 0 || !strictParsed.success) {
          const allErrors: OnboardingIssue[] =
            errorIssues.length > 0
              ? errorIssues
              : (strictParsed.error?.issues.map((zi) => ({
                  severity: "error" as const,
                  code: "INVALID_STEP_KEY",
                  path: zi.path.map(String).join(".") || "steps",
                  message: zi.message,
                })) ?? []);
          throw validation(
            "ONBOARDING_DRAFT_INVALID",
            allErrors[0]?.message ?? "Fix the highlighted issues before publishing.",
            {
              issuePaths: allErrors.map((i) => i.path),
              issueCodes: allErrors.map((i) => i.code),
              issueMessages: allErrors.map((i) => i.message),
            },
          );
        }

        const strictDef: OnboardingDefinition = strictParsed.data;
        const prunedLayout = pruneOnboardingLayout(draft.layout, strictDef);

        const [latestRow] = await tx
          .select({ maxVer: sql<number>`COALESCE(MAX(${onboardingWizardVersions.versionNumber}), 0)` })
          .from(onboardingWizardVersions)
          .where(eq(onboardingWizardVersions.wizardId, head.id));
        const versionNumber = Number(latestRow?.maxVer ?? 0) + 1;

        const now = clock.now();
        const versionPublicId = ulid(now.getTime());
        const definitionSha256 = sha256Hex(canonicalJson(strictDef));
        const changeSummary = input.changeSummary.trim();

        const [insertHeader] = await tx.insert(onboardingWizardVersions).values({
          publicId: versionPublicId,
          wizardId: head.id,
          versionNumber,
          definition: strictDef,
          layout: prunedLayout,
          definitionSha256,
          changeSummary,
          requireRepeat: input.requireRepeat,
          publishedByUserId: principal.userId,
          publishedAt: now,
          createdAt: now,
        });
        const insertedId = Number((insertHeader as { insertId?: number | bigint }).insertId);
        if (!Number.isSafeInteger(insertedId) || insertedId <= 0) {
          throw new Error("ONBOARDING_VERSION_INSERT_FAILED");
        }

        const nextHeadRowVersion = head.rowVersion + 1;
        const nextDraftRowVersion = draft.rowVersion + 1;
        const nextRepeatFloor = input.requireRepeat
          ? Math.max(head.lastRequireRepeatVersion, versionNumber)
          : head.lastRequireRepeatVersion;

        await tx
          .update(onboardingWizard)
          .set({
            currentVersionId: insertedId,
            lastRequireRepeatVersion: nextRepeatFloor,
            rowVersion: nextHeadRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingWizard.id, head.id));

        await tx
          .update(onboardingWizardDraft)
          .set({
            baseVersionId: insertedId,
            definition: strictDef as OnboardingDraftDefinition,
            layout: prunedLayout,
            updatedByUserId: principal.userId,
            rowVersion: nextDraftRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingWizardDraft.id, draft.id));

        await audit.record(
          {
            category: "admin",
            eventName: "onboarding.wizard.published",
            action: "publish",
            outcome: "completed",
            severity: "WARN",
            actor: { userId: principal.userId, role: principal.role },
            resource: { type: "onboarding_wizard", id: head.id, publicId: versionPublicId },
            correlationId: currentCorrelation(ulid(now.getTime())),
            attributes: {
              version_public_id: versionPublicId,
              version_number: versionNumber,
              definition_sha256: definitionSha256,
              require_repeat: input.requireRepeat,
              audience: strictDef.audience,
              automations_globally_enabled: evalRes.automationsGloballyEnabled,
            },
            safeCounts: {
              steps: strictDef.steps.length,
              visible_steps: countCustomerVisibleSteps(strictDef),
              automation_steps: strictDef.steps.filter((s) => s.type === "automation").length,
            },
          },
          tx,
        );

        const warnings = evalRes.issues.filter((i) => i.severity === "warning");
        return {
          versionPublicId,
          versionNumber,
          definitionSha256,
          publishedAt: now,
          headRowVersion: nextHeadRowVersion,
          draftRowVersion: nextDraftRowVersion,
          automationsGloballyEnabled: evalRes.automationsGloballyEnabled,
          warnings,
        };
      });
    },

    async setEnabled(principal, input) {
      return db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx, { requireStepUp: true });
        const { head } = await ensureSingletonRowsInTx(tx, "update");

        if (head.rowVersion !== input.expectedHeadVersion) {
          throw conflict(
            "ONBOARDING_HEAD_CONFLICT",
            "Another administrator updated the welcome wizard switch. Reload and try again.",
          );
        }

        let publishedRow: typeof onboardingWizardVersions.$inferSelect | undefined;
        if (head.currentVersionId) {
          const [ver] = await tx
            .select()
            .from(onboardingWizardVersions)
            .where(eq(onboardingWizardVersions.id, head.currentVersionId))
            .limit(1);
          publishedRow = ver;
        }

        // Turning the wizard OFF is a recovery path and must never depend on
        // the automations port or settings being healthy; only `enabled: true`
        // runs live dependency and embedded-action validation.
        let automationsGloballyEnabled = true;
        if (input.enabled) {
          if (!publishedRow) {
            throw conflict(
              "ONBOARDING_NOT_PUBLISHED",
              "Publish a welcome wizard version before turning it on for customers.",
            );
          }
          const evalRes = await evaluateDefinitionIssues(
            publishedRow.definition as OnboardingDraftDefinition,
            {
              tx,
              lockPoliciesShared: true,
              checkLiveDependencies: true,
            },
          );
          automationsGloballyEnabled = evalRes.automationsGloballyEnabled;
          if (!evalRes.publishable) {
            const brokenErrors = evalRes.issues.filter((i) => i.severity === "error");
            throw new DomainError(
              "CONFLICT",
              "ONBOARDING_PUBLISHED_VERSION_BROKEN",
              brokenErrors[0]?.message ??
                "The published welcome wizard references an unavailable policy or action. Publish an updated version before turning it on.",
              {
                issuePaths: brokenErrors.map((i) => i.path),
                issueCodes: brokenErrors.map((i) => i.code),
              },
            );
          }
        }

        const now = clock.now();
        const nextRowVersion = head.rowVersion + 1;
        const nextFirstEnabledAt = head.firstEnabledAt ?? (input.enabled ? now : null);

        await tx
          .update(onboardingWizard)
          .set({
            enabled: input.enabled,
            firstEnabledAt: nextFirstEnabledAt,
            rowVersion: nextRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingWizard.id, head.id));

        await audit.record(
          {
            category: "admin",
            eventName: input.enabled ? "onboarding.wizard.enabled" : "onboarding.wizard.disabled",
            action: "update",
            outcome: "completed",
            severity: "WARN",
            actor: { userId: principal.userId, role: principal.role },
            resource: {
              type: "onboarding_wizard",
              id: head.id,
              publicId: publishedRow?.publicId ?? head.publicId,
            },
            correlationId: currentCorrelation(ulid(now.getTime())),
            attributes: {
              enabled: input.enabled,
              version_public_id: publishedRow?.publicId ?? null,
              version_number: publishedRow?.versionNumber ?? 0,
              head_row_version: nextRowVersion,
            },
          },
          tx,
        );

        return {
          enabled: input.enabled,
          firstEnabledAt: nextFirstEnabledAt,
          rowVersion: nextRowVersion,
          automationsGloballyEnabled,
        };
      });
    },

    async listVersions(principal, input) {
      const limit = Math.min(Math.max(input?.limit ?? 50, 1), 100);
      const { head, rows } = await db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
        const { head: headRow } = await ensureSingletonRowsInTx(tx, "share");
        const verRows = await tx
          .select()
          .from(onboardingWizardVersions)
          .where(eq(onboardingWizardVersions.wizardId, headRow.id))
          .orderBy(desc(onboardingWizardVersions.versionNumber))
          .limit(limit);
        return { head: headRow, rows: verRows };
      });

      const countsById = await computeCountsByVersionIds(rows.map((r) => r.id));
      const versions: OnboardingVersionListItem[] = rows.map((row) => ({
        ...toVersionSummary(row),
        isActive: head.enabled && head.currentVersionId === row.id,
        counts: countsById.get(row.id) ?? {
          started: 0,
          inProgress: 0,
          completed: 0,
          declined: 0,
        },
      }));

      return { versions };
    },

    async getVersion(principal, input): Promise<OnboardingVersionDetail> {
      const { head, row } = await db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
        const { head: headRow } = await ensureSingletonRowsInTx(tx, "share");
        const [found] = await tx
          .select()
          .from(onboardingWizardVersions)
          .where(eq(onboardingWizardVersions.publicId, input.versionPublicId))
          .limit(1);
        if (!found || found.wizardId !== headRow.id) {
          throw notFound("ONBOARDING_VERSION_NOT_FOUND");
        }
        return { head: headRow, row: found };
      });

      const countsById = await computeCountsByVersionIds([row.id]);
      return {
        ...toVersionSummary(row),
        isActive: head.enabled && head.currentVersionId === row.id,
        counts: countsById.get(row.id) ?? {
          started: 0,
          inProgress: 0,
          completed: 0,
          declined: 0,
        },
        definition: row.definition,
        layout: row.layout ?? null,
      };
    },

    async preview(principal, input): Promise<OnboardingPreviewResult> {
      await db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
      });

      const definition = input.definition;
      const evalRes = await evaluateDefinitionIssues(definition, {
        checkLiveDependencies: true,
      });
      const automationsPort = resolveAutomationsPort(deps);

      const mfaIndex = definition.steps.findIndex((s) => s.type === "mfa");
      const visibleSteps = definition.steps.filter((s) => s.type !== "automation");
      const totalSteps = visibleSteps.length;

      const screens: OnboardingPreviewScreen[] = [];
      const automations: OnboardingPreviewAutomationItem[] = [];

      let visibleNumber = 0;
      let lastVisibleKey: string | null = null;
      let prevVisibleIndex = -1;

      for (let idx = 0; idx < definition.steps.length; idx += 1) {
        const step = definition.steps[idx]!;
        if (step.type === "automation") {
          const previewRes = await automationsPort.previewEmbeddedActions(principal, {
            triggerKey: DEFAULT_EMBEDDED_TRIGGER_KEY,
            steps: step.actions,
            sampleFields: {
              wizard_version: 1,
              step_key: lastVisibleKey ?? step.key,
              step_type: "info",
              portal_link: new URL("/", deps.config.canonicalOrigin).href,
            },
          });
          automations.push({
            stepKey: step.key,
            afterScreenStepKey: lastVisibleKey,
            valid: previewRes.valid,
            engineEnabled: previewRes.engineEnabled,
            issues: previewRes.issues.map((issue) => ({
              actionIndex: issue.actionIndex,
              stepKey: issue.stepKey,
              field: issue.field,
              code: issue.code,
              message: issue.message,
            })),
            plannedSteps: previewRes.plannedSteps.map((planned) => ({
              stepIndex: planned.stepIndex,
              stepKey: planned.stepKey,
              actionKey: planned.actionKey,
              wouldRun: planned.wouldRun,
              previewSummary: planned.previewSummary,
            })),
          });
          continue;
        }

        visibleNumber += 1;
        const isPreMfa = mfaIndex >= 0 && idx < mfaIndex;
        const canGoBack = isPreMfa
          ? visibleNumber > 1
          : prevVisibleIndex >= 0 &&
            prevVisibleIndex > mfaIndex &&
            definition.steps[prevVisibleIndex]?.type === "info";

        if (step.type === "info") {
          screens.push({
            stepNumber: visibleNumber,
            totalSteps,
            stepKey: step.key,
            linksAsText: isPreMfa,
            canGoBack,
            screen: {
              type: "info",
              title: step.title,
              body: step.body,
              highlights: [...step.highlights],
              buttonLabel: step.buttonLabel,
            },
          });
        } else if (step.type === "mfa") {
          screens.push({
            stepNumber: visibleNumber,
            totalSteps,
            stepKey: step.key,
            linksAsText: true,
            canGoBack: false,
            screen: {
              type: "mfa",
              intro: step.intro,
            },
          });
        } else {
          const expectedKind = step.type === "custom_acceptance" ? "custom_acceptance" : "standard";
          const choice = evalRes.choicesByPublicId.get(step.policyPublicId.trim());
          if (!choice || choice.kind !== expectedKind) {
            screens.push({
              stepNumber: visibleNumber,
              totalSteps,
              stepKey: step.key,
              linksAsText: false,
              canGoBack,
              screen: {
                type: step.type,
                available: false,
                policyPublicId: step.policyPublicId,
                reason: !step.policyPublicId.trim()
                  ? "No policy selected yet."
                  : !choice
                    ? "Selected policy is unavailable or unpublished."
                    : "Selected policy kind does not match this step.",
                onDecline: step.onDecline,
              },
            });
          } else {
            screens.push({
              stepNumber: visibleNumber,
              totalSteps,
              stepKey: step.key,
              linksAsText: false,
              canGoBack,
              screen: {
                type: step.type,
                available: true,
                policyPublicId: choice.policyPublicId,
                versionPublicId: choice.versionPublicId,
                versionNumber: choice.versionNumber,
                versionLabel: choice.versionLabel,
                title: choice.title,
                bodyText: choice.bodyText,
                contentFormat: choice.contentFormat,
                effectiveSignatureMode:
                  step.signatureMode === "typed_name" || choice.requiresTypedSignature
                    ? "typed_name"
                    : "checkbox",
                onDecline: step.onDecline,
              },
            });
          }
        }

        lastVisibleKey = step.key;
        prevVisibleIndex = idx;
      }

      return {
        welcomeTitle: definition.welcomeTitle,
        audience: definition.audience,
        automationsGloballyEnabled: evalRes.automationsGloballyEnabled,
        issues: evalRes.issues,
        publishable: evalRes.publishable,
        screens,
        automations,
      };
    },

    async policyOptions(principal, input) {
      await db.transaction(async (tx) => {
        await verifyAdminActorInTx(principal, tx);
      });
      const choices = await resolveCompliancePoliciesPort(deps).listOnboardingPolicyChoices({
        kind: input?.kind,
      });
      return { choices: choices.map(mapChoiceToOption) };
    },
  };
}
