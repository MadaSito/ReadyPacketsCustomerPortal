/**
 * Increment 12 (D2, D3, D4, D5, D7, D8, Security Rulings 1–10) — Customer runner service
 * (`services.onboarding.runner`).
 *
 * Owner: integrations maintainer (`server/modules/onboarding/runner.ts`).
 *
 * Security & correctness invariants:
 *  - Every runner mutation executes `identity.transitions.assertCurrentStepInTx(principal,
 *    ["complete_onboarding"], tx, { lock: "update" })` as its VERY FIRST statement in `tx`.
 *  - Deadlock-free lock order: `users` FOR UPDATE -> `user_sessions` -> `onboarding_wizard`
 *    FOR SHARE -> `onboarding_progress` FOR UPDATE -> `policy_documents` / `policy_versions`
 *    FOR SHARE -> evidence & job rows.
 *  - `state` is strictly read-only: zero writes, zero audit events, zero operational alerts,
 *    and zero side effects during `pre_mfa`.
 *  - Version CAS (`ONBOARDING_VERSION_CHANGED`), rowVersion & stepKey CAS (`ONBOARDING_STEP_CHANGED`),
 *    and echoed `policyVersionPublicId` + `contentHash` verification (`POLICY_VERSION_CHANGED`).
 *  - Confirmed-unavailable policy steps fail closed onto `status: "blocked"`
 *    (`ONBOARDING_POLICY_UNAVAILABLE`), emitting `onboarding.step_blocked_unavailable` and one
 *    de-duplicated `opsAlerts` alert per broken policy.
 *  - Declines record append-only `policy_declines` (de-duplicated per `(user, policyVersion,
 *    wizardVersion)`), emit `onboarding.declined` once per semantic decline, and when
 *    `onDecline === "end_session"` revoke ONLY the initiating session (`identity.endSessionInTx`).
 */
import { and, eq } from "drizzle-orm";
import {
  countCustomerVisibleSteps,
  ONBOARDING_WIZARD_KEY,
  type OnboardingDefinition,
  type OnboardingRunnerCurrentScreen,
  type OnboardingRunnerDeclineResult,
  type OnboardingRunnerState,
  type OnboardingStep,
  type OnboardingStepResultRecord,
} from "../../../shared/onboardingWizard.js";
import type { TransitionStep } from "../../../shared/domain.js";
import { effectiveMfaMethod, type MfaMethod } from "../../../shared/mfaMethod.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, forbidden, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { assuranceAccounts } from "../assurance/schema.js";
import { userSessions, users } from "../identity/schema.js";
import { WELCOME_PRE_MFA_STEPS } from "../identity/transitions.js";
import { currentCorrelation } from "../jobs/queue.js";
import {
  resolveAutomationsPort,
  resolveCompliancePoliciesPort,
  type EvaluatedPolicySetItem,
  type EvaluatePolicySetItemInput,
} from "./bridges.js";
import type { OnboardingRunnerService } from "./index.js";
import {
  onboardingProgress,
  onboardingWizard,
  onboardingWizardVersions,
} from "./schema.js";

const DEFAULT_WELCOME_TITLE = "Welcome to ReadyPackets";
const EMBEDDED_TRIGGER_KEY = "onboarding.step_completed";

interface ActiveWizardSnapshot {
  head: typeof onboardingWizard.$inferSelect;
  version: typeof onboardingWizardVersions.$inferSelect;
  definition: OnboardingDefinition;
}

interface StepCompletionContext {
  stepKey: string;
  stepType: OnboardingStep["type"];
  policyPublicId: string | null;
  policyVersion: number | null;
  acceptancePublicId: string | null;
}

/** Button label of the Increment 17 (R13) information-only `mfa` step. */
export const MFA_INFO_BUTTON_LABEL = "Continue";

/** True when the wizard `mfa` step is an information step with Continue (R13): e-mail code or both. */
function mfaStepIsInformational(method: MfaMethod): boolean {
  return method === "email" || method === "both";
}

function findMfaIndex(definition: OnboardingDefinition): number {
  return definition.steps.findIndex((s) => s.type === "mfa");
}

function visibleStepNumberFor(definition: OnboardingDefinition, stepKey: string): number | null {
  let num = 0;
  for (const step of definition.steps) {
    if (step.type === "automation") continue;
    num += 1;
    if (step.key === stepKey) return num;
  }
  return null;
}

function previousBackTargetIndex(
  definition: OnboardingDefinition,
  fromIndex: number,
  stepResults: readonly OnboardingStepResultRecord[],
): number {
  const mfaIndex = findMfaIndex(definition);
  const hasPostSignInPreMfaCompletion =
    mfaIndex > 0 &&
    definition.steps
      .slice(0, mfaIndex)
      .some((s) => s.type === "info" && hasStepOutcome(stepResults, s.key, ["completed"]));

  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    const candidate = definition.steps[i];
    if (!candidate || candidate.type === "automation") {
      continue;
    }
    if (candidate.type === "mfa") {
      if (hasPostSignInPreMfaCompletion) {
        continue;
      }
      return -1;
    }
    if (candidate.type !== "info") {
      return -1;
    }
    if (mfaIndex >= 0 && i < mfaIndex) {
      return hasStepOutcome(stepResults, candidate.key, ["completed"]) ? i : -1;
    }
    return i;
  }
  return -1;
}

function buildPolicyEvalInputs(definition: OnboardingDefinition): EvaluatePolicySetItemInput[] {
  const items: EvaluatePolicySetItemInput[] = [];
  for (const step of definition.steps) {
    if (step.type === "policy" || step.type === "custom_acceptance") {
      items.push({
        policyPublicId: step.policyPublicId,
        signatureMode: step.signatureMode,
        expectedKind: step.type === "custom_acceptance" ? "custom_acceptance" : "standard",
      });
    }
  }
  return items;
}

function hasStepOutcome(
  results: readonly OnboardingStepResultRecord[],
  stepKey: string,
  outcomes: readonly OnboardingStepResultRecord["outcome"][],
): boolean {
  return results.some((r) => r.stepKey === stepKey && outcomes.includes(r.outcome));
}

export function createOnboardingRunnerService(deps: ModuleDeps): OnboardingRunnerService {
  const { db, clock, audit } = deps;

  /**
   * All runner mutations run at `READ COMMITTED` with `users.id FOR UPDATE`
   * acquired first via `identity.transitions.assertCurrentStepInTx(..., { lock: "update" })`.
   * Same-user concurrent calls serialize on the `users` row lock, while
   * InnoDB `READ COMMITTED` avoids gap/next-key locks on absent unique index
   * keys in `onboarding_progress`, `policy_acceptances`, and `policy_declines`
   * across distinct customers entering, accepting, or declining concurrently.
   */
  const writeTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    db.transaction(fn, { isolationLevel: "read committed" });

  async function loadActiveWizard(
    tx: DbOrTx,
    opts?: { lockHeadShared?: boolean },
  ): Promise<ActiveWizardSnapshot | null> {
    if (deps.config.onboardingDisabled === true) {
      return null;
    }
    const baseQuery = tx
      .select({
        head: onboardingWizard,
        version: onboardingWizardVersions,
      })
      .from(onboardingWizard)
      .leftJoin(
        onboardingWizardVersions,
        eq(onboardingWizardVersions.id, onboardingWizard.currentVersionId),
      )
      .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
      .limit(1);

    const [joined] =
      opts?.lockHeadShared && "for" in baseQuery
        ? await (tx as Tx)
            .select({
              head: onboardingWizard,
              version: onboardingWizardVersions,
            })
            .from(onboardingWizard)
            .leftJoin(
              onboardingWizardVersions,
              eq(onboardingWizardVersions.id, onboardingWizard.currentVersionId),
            )
            .where(eq(onboardingWizard.wizardKey, ONBOARDING_WIZARD_KEY))
            .limit(1)
            .for("share")
        : await baseQuery;

    const head = joined?.head;
    if (!head || !head.enabled || !head.currentVersionId) {
      return null;
    }

    if (!joined?.version) {
      throw conflict(
        "ONBOARDING_VERSION_CHANGED",
        "A newer version of the welcome wizard was published. Reloading the updated steps.",
      );
    }

    return {
      head,
      version: joined.version,
      definition: joined.version.definition,
    };
  }

  async function audienceApplies(
    tx: DbOrTx,
    userId: number,
    snapshot: ActiveWizardSnapshot,
  ): Promise<boolean> {
    if (snapshot.definition.audience === "all_customers") {
      return true;
    }
    if (!snapshot.head.firstEnabledAt) {
      return false;
    }
    const [userRow] = await tx
      .select({ createdAt: users.createdAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!userRow) return false;
    return userRow.createdAt.getTime() >= snapshot.head.firstEnabledAt.getTime();
  }

  async function evaluatePoliciesForDefinition(
    tx: DbOrTx,
    userId: number,
    definition: OnboardingDefinition,
    lockShared: boolean,
  ): Promise<{
    byKey: Map<string, EvaluatedPolicySetItem>;
    expectedSignerName: string | null;
  }> {
    const inputs = buildPolicyEvalInputs(definition);
    if (inputs.length === 0) {
      return { byKey: new Map(), expectedSignerName: null };
    }
    const compliancePolicies = resolveCompliancePoliciesPort(deps);
    const evaluated = await compliancePolicies.evaluateUserPolicySet({
      userId,
      items: inputs,
      tx,
      lockShared,
    });
    const byKey = new Map<string, EvaluatedPolicySetItem>();
    for (let i = 0; i < inputs.length; i += 1) {
      const item = evaluated.items[i];
      if (item) {
        const key = `${inputs[i]!.policyPublicId}:${inputs[i]!.signatureMode}:${inputs[i]!.expectedKind ?? ""}`;
        byKey.set(key, item);
      }
    }
    return { byKey, expectedSignerName: evaluated.expectedSignerName };
  }

  function lookupEvaluatedStep(
    byKey: Map<string, EvaluatedPolicySetItem>,
    step: Extract<OnboardingStep, { type: "policy" | "custom_acceptance" }>,
  ): EvaluatedPolicySetItem | undefined {
    const expectedKind = step.type === "custom_acceptance" ? "custom_acceptance" : "standard";
    return byKey.get(`${step.policyPublicId}:${step.signatureMode}:${expectedKind}`);
  }

  async function didCompletePreMfaInCurrentSession(
    tx: Tx,
    principal: SessionPrincipal,
    mfaVerifiedAt: Date | null,
  ): Promise<boolean> {
    if (principal.authMethod !== "local" || mfaVerifiedAt === null) {
      return false;
    }
    const [sessionRow] = await tx
      .select({
        authMethod: userSessions.authMethod,
        authenticatedAt: userSessions.authenticatedAt,
      })
      .from(userSessions)
      .where(eq(userSessions.publicId, principal.sessionId))
      .limit(1);
    if (!sessionRow || sessionRow.authMethod !== "local") {
      return false;
    }
    const [accountRow] = await tx
      .select({
        recoveryAcknowledgedAt: assuranceAccounts.recoveryAcknowledgedAt,
      })
      .from(assuranceAccounts)
      .where(eq(assuranceAccounts.userId, principal.userId))
      .limit(1);
    if (!accountRow?.recoveryAcknowledgedAt) {
      return false;
    }
    const enrolledAtMs = accountRow.recoveryAcknowledgedAt.getTime();
    return (
      enrolledAtMs >= sessionRow.authenticatedAt.getTime() &&
      enrolledAtMs >= mfaVerifiedAt.getTime()
    );
  }

  /**
   * Increment 17 (R13): the account's effective second factor, read in the caller's transaction. The stored
   * preference is never authority for administrators or external accounts (effectiveMfaMethod).
   */
  async function effectiveMfaMethodInTx(tx: DbOrTx, userId: number): Promise<MfaMethod> {
    const [row] = await tx
      .select({ role: users.role, authSource: users.authSource, mfaMethod: users.mfaMethod })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return row ? effectiveMfaMethod(row) : "authenticator";
  }

  function buildScreenForStep(
    definition: OnboardingDefinition,
    stepIndex: number,
    stepResults: readonly OnboardingStepResultRecord[],
    byKey: Map<string, EvaluatedPolicySetItem>,
    expectedSignerName: string | null,
    declinedStay: boolean,
    mfaMethod: MfaMethod,
  ):
    | { kind: "screen"; screen: OnboardingRunnerCurrentScreen }
    | { kind: "blocked"; stepKey: string } {
    const step = definition.steps[stepIndex]!;
    if (step.type === "mfa") {
      return {
        kind: "screen",
        screen: {
          type: "mfa_info",
          stepKey: step.key,
          intro: step.intro,
          method: mfaMethod,
          buttonLabel: MFA_INFO_BUTTON_LABEL,
          canGoBack: previousBackTargetIndex(definition, stepIndex, stepResults) >= 0,
        },
      };
    }
    if (step.type === "info") {
      return {
        kind: "screen",
        screen: {
          type: "info",
          stepKey: step.key,
          title: step.title,
          body: step.body,
          highlights: [...step.highlights],
          buttonLabel: step.buttonLabel,
          linksAsText: false,
          canGoBack: previousBackTargetIndex(definition, stepIndex, stepResults) >= 0,
        },
      };
    }

    if (step.type === "policy" || step.type === "custom_acceptance") {
      const evaluated = lookupEvaluatedStep(byKey, step);
      if (!evaluated || !evaluated.available || !evaluated.policy) {
        return { kind: "blocked", stepKey: step.key };
      }
      return {
        kind: "screen",
        screen: {
          type: step.type,
          stepKey: step.key,
          policyPublicId: step.policyPublicId,
          policyVersionPublicId: evaluated.policy.versionPublicId,
          versionNumber: evaluated.policy.versionNumber,
          versionLabel: evaluated.policy.versionLabel,
          title: evaluated.policy.title,
          bodyText: evaluated.policy.bodyText,
          contentFormat: evaluated.policy.contentFormat,
          contentHash: evaluated.policy.contentHash,
          signatureMode: evaluated.effectiveSignatureMode,
          expectedNameHint:
            evaluated.effectiveSignatureMode === "typed_name" ? expectedSignerName : null,
          onDecline: step.onDecline,
          declinedStay,
        },
      };
    }

    throw new Error(`Unexpected non-screen step at index ${stepIndex}: ${step.type}`);
  }

  async function recordBlockedUnavailableInTx(
    tx: Tx,
    principal: SessionPrincipal,
    snapshot: ActiveWizardSnapshot,
    step: Extract<OnboardingStep, { type: "policy" | "custom_acceptance" }>,
    correlationId: string,
  ): Promise<void> {
    await audit.record(
      {
        category: "system",
        eventName: "onboarding.step_blocked_unavailable",
        action: "block",
        outcome: "refused",
        severity: "WARN",
        reasonCode: "ONBOARDING_POLICY_UNAVAILABLE",
        actor: { userId: principal.userId, role: "customer" },
        resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
        correlationId,
        attributes: {
          wizard_version: snapshot.version.versionNumber,
          step_key: step.key,
          step_type: step.type,
          policy_public_id: step.policyPublicId,
        },
      },
      tx,
    );

    await deps.services.opsAlerts.emit(
      {
        source: "onboarding",
        severity: "error",
        code: "ONBOARDING_POLICY_UNAVAILABLE",
        dedupKey: `onboarding:policy_unavailable:${snapshot.version.versionNumber}:${step.policyPublicId}`,
        title: "Welcome wizard blocked by unavailable policy",
        text: `Welcome wizard version ${snapshot.version.versionNumber} step ${step.key} references a policy that is unavailable to customers. Restore the policy, publish a new wizard version, or turn the wizard off.`,
        correlationId,
      },
      tx,
    );
  }

  async function walkForwardFromIndexInTx(
    tx: Tx,
    principal: SessionPrincipal,
    snapshot: ActiveWizardSnapshot,
    startIndex: number,
    stepResults: OnboardingStepResultRecord[],
    initialContext: StepCompletionContext,
    correlationId: string,
    now: Date,
    opts: {
      passOverPreMfaInfo: boolean;
      resumeTargetKey?: string | null;
    },
  ): Promise<
    | { outcome: "stopped"; stepIndex: number; stepKey: string }
    | { outcome: "blocked"; stepIndex: number; stepKey: string }
    | { outcome: "completed" }
  > {
    const { definition, version } = snapshot;
    const mfaIndex = findMfaIndex(definition);
    const { byKey } = await evaluatePoliciesForDefinition(
      tx,
      principal.userId,
      definition,
      true,
    );
    const automationsPort = resolveAutomationsPort(deps);
    const mfaMethod = mfaIndex >= startIndex ? await effectiveMfaMethodInTx(tx, principal.userId) : "authenticator";

    let lastContext = initialContext;

    for (let idx = startIndex; idx < definition.steps.length; idx += 1) {
      const step = definition.steps[idx]!;

      if (step.type === "info") {
        if (mfaIndex >= 0 && idx < mfaIndex) {
          const alreadyPassedOver = hasStepOutcome(stepResults, step.key, ["passed_over"]);
          const alreadyCompletedAndNotCurrent =
            opts.resumeTargetKey !== undefined &&
            opts.resumeTargetKey !== step.key &&
            hasStepOutcome(stepResults, step.key, ["completed"]);
          if (opts.passOverPreMfaInfo || alreadyPassedOver || alreadyCompletedAndNotCurrent) {
            if (!hasStepOutcome(stepResults, step.key, ["completed", "passed_over"])) {
              stepResults.push({
                wizardVersionNumber: version.versionNumber,
                stepKey: step.key,
                stepType: "info",
                outcome: "passed_over",
                recordedAt: now.toISOString(),
              });
            }
            lastContext = {
              stepKey: step.key,
              stepType: "info",
              policyPublicId: null,
              policyVersion: null,
              acceptancePublicId: null,
            };
            continue;
          }
        }
        return { outcome: "stopped", stepIndex: idx, stepKey: step.key };
      }

      if (step.type === "mfa") {
        // R13: e-mail / both accounts see this step as information with Continue (completed via advance).
        if (mfaStepIsInformational(mfaMethod) && !hasStepOutcome(stepResults, step.key, ["completed", "passed_over"])) {
          return { outcome: "stopped", stepIndex: idx, stepKey: step.key };
        }
        if (!hasStepOutcome(stepResults, step.key, ["completed", "passed_over"])) {
          stepResults.push({
            wizardVersionNumber: version.versionNumber,
            stepKey: step.key,
            stepType: "mfa",
            outcome: "passed_over",
            recordedAt: now.toISOString(),
          });
        }
        lastContext = {
          stepKey: step.key,
          stepType: "mfa",
          policyPublicId: null,
          policyVersion: null,
          acceptancePublicId: null,
        };
        continue;
      }

      if (step.type === "automation") {
        if (!hasStepOutcome(stepResults, step.key, ["queued", "skipped"])) {
          const enqueueRes = await automationsPort.enqueueEmbeddedActions(
            {
              sourcePublicId: version.publicId,
              sourceName: "Welcome wizard",
              sourceVersion: version.versionNumber,
              stepKey: step.key,
              triggerKey: EMBEDDED_TRIGGER_KEY,
              idempotencyKey: `onb:v${version.versionNumber}:u${principal.userId}:s:${step.key}`,
              actorUserId: principal.userId,
              subjectUserId: principal.userId,
              fields: {
                wizard_version: version.versionNumber,
                step_key: lastContext.stepKey,
                step_type: lastContext.stepType,
                policy_public_id: lastContext.policyPublicId,
                policy_version: lastContext.policyVersion,
                acceptance_public_id: lastContext.acceptancePublicId,
              },
              steps: step.actions,
              parentCorrelationId: correlationId,
            },
            tx,
          );

          if (enqueueRes.status === "queued") {
            stepResults.push({
              wizardVersionNumber: version.versionNumber,
              stepKey: step.key,
              stepType: "automation",
              outcome: "queued",
              recordedAt: now.toISOString(),
              automationRunPublicId: enqueueRes.runPublicId,
            });
            await audit.record(
              {
                category: "business",
                eventName: "onboarding.action_queued",
                action: "enqueue",
                outcome: "completed",
                actor: { userId: principal.userId, role: "customer" },
                resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
                correlationId,
                attributes: {
                  wizard_version: version.versionNumber,
                  step_key: step.key,
                  source_key: enqueueRes.sourceKey,
                  enqueue_status: "queued",
                  run_public_id: enqueueRes.runPublicId,
                },
                safeCounts: {
                  actions: step.actions.length,
                },
              },
              tx,
            );
          } else {
            stepResults.push({
              wizardVersionNumber: version.versionNumber,
              stepKey: step.key,
              stepType: "automation",
              outcome: "skipped",
              recordedAt: now.toISOString(),
              automationRunPublicId: enqueueRes.runPublicId,
            });
            const skipReasonCode =
              enqueueRes.status === "skipped_disabled"
                ? "AUTOMATIONS_DISABLED"
                : enqueueRes.status === "skipped_trashed"
                  ? "SUBJECT_TRASHED"
                  : "DEDUPLICATED";
            await audit.record(
              {
                category: "business",
                eventName: "onboarding.action_skipped",
                action: "enqueue",
                outcome: "canceled",
                reasonCode: skipReasonCode,
                actor: { userId: principal.userId, role: "customer" },
                resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
                correlationId,
                attributes: {
                  wizard_version: version.versionNumber,
                  step_key: step.key,
                  source_key: enqueueRes.sourceKey,
                  enqueue_status: enqueueRes.status,
                  run_public_id: enqueueRes.runPublicId,
                },
                safeCounts: {
                  actions: step.actions.length,
                },
              },
              tx,
            );
          }
        }
        continue;
      }

      // `policy` | `custom_acceptance`
      const evaluated = lookupEvaluatedStep(byKey, step);
      if (!evaluated || !evaluated.available || !evaluated.policy) {
        await recordBlockedUnavailableInTx(tx, principal, snapshot, step, correlationId);
        return { outcome: "blocked", stepIndex: idx, stepKey: step.key };
      }

      if (evaluated.met) {
        if (!hasStepOutcome(stepResults, step.key, ["completed", "passed_over"])) {
          stepResults.push({
            wizardVersionNumber: version.versionNumber,
            stepKey: step.key,
            stepType: step.type,
            outcome: "passed_over",
            recordedAt: now.toISOString(),
            signatureMode: evaluated.effectiveSignatureMode,
            policyVersionNumber: evaluated.policy.versionNumber,
          });
        }
        lastContext = {
          stepKey: step.key,
          stepType: step.type,
          policyPublicId: step.policyPublicId,
          policyVersion: evaluated.policy.versionNumber,
          acceptancePublicId: null,
        };
        continue;
      }

      return { outcome: "stopped", stepIndex: idx, stepKey: step.key };
    }

    return { outcome: "completed" };
  }

  async function buildActiveStateViewInTx(
    tx: DbOrTx,
    principal: SessionPrincipal,
    snapshot: ActiveWizardSnapshot,
    progressRow: typeof onboardingProgress.$inferSelect,
    opts?: { forceBlockedStepKey?: string | null },
  ): Promise<Extract<OnboardingRunnerState, { phase: "active" }>> {
    const totalSteps = countCustomerVisibleSteps(snapshot.definition);

    if (progressRow.state === "completed") {
      return {
        phase: "active",
        welcomeTitle: snapshot.definition.welcomeTitle,
        wizardVersionPublicId: snapshot.version.publicId,
        wizardVersionNumber: snapshot.version.versionNumber,
        rowVersion: progressRow.rowVersion,
        status: "completed",
        blockedCode: null,
        blockedStepKey: null,
        stepNumber: null,
        totalSteps,
        currentScreen: null,
      };
    }

    if (opts?.forceBlockedStepKey) {
      return {
        phase: "active",
        welcomeTitle: snapshot.definition.welcomeTitle,
        wizardVersionPublicId: snapshot.version.publicId,
        wizardVersionNumber: snapshot.version.versionNumber,
        rowVersion: progressRow.rowVersion,
        status: "blocked",
        blockedCode: "ONBOARDING_POLICY_UNAVAILABLE",
        blockedStepKey: opts.forceBlockedStepKey,
        stepNumber: visibleStepNumberFor(snapshot.definition, opts.forceBlockedStepKey),
        totalSteps,
        currentScreen: null,
      };
    }

    const currentKey = progressRow.currentStepKey;
    const stepIndex = currentKey
      ? snapshot.definition.steps.findIndex((s) => s.key === currentKey)
      : -1;
    if (stepIndex < 0) {
      return {
        phase: "active",
        welcomeTitle: snapshot.definition.welcomeTitle,
        wizardVersionPublicId: snapshot.version.publicId,
        wizardVersionNumber: snapshot.version.versionNumber,
        rowVersion: progressRow.rowVersion,
        status: "blocked",
        blockedCode: "ONBOARDING_POLICY_UNAVAILABLE",
        blockedStepKey: currentKey,
        stepNumber: null,
        totalSteps,
        currentScreen: null,
      };
    }

    const { byKey, expectedSignerName } = await evaluatePoliciesForDefinition(
      tx,
      principal.userId,
      snapshot.definition,
      false,
    );
    const currentStep = snapshot.definition.steps[stepIndex];
    const mfaMethod: MfaMethod =
      currentStep?.type === "mfa" ? await effectiveMfaMethodInTx(tx, principal.userId) : "authenticator";
    const rendered = buildScreenForStep(
      snapshot.definition,
      stepIndex,
      progressRow.stepResults,
      byKey,
      expectedSignerName,
      progressRow.state === "declined",
      mfaMethod,
    );

    if (rendered.kind === "blocked") {
      return {
        phase: "active",
        welcomeTitle: snapshot.definition.welcomeTitle,
        wizardVersionPublicId: snapshot.version.publicId,
        wizardVersionNumber: snapshot.version.versionNumber,
        rowVersion: progressRow.rowVersion,
        status: "blocked",
        blockedCode: "ONBOARDING_POLICY_UNAVAILABLE",
        blockedStepKey: rendered.stepKey,
        stepNumber: visibleStepNumberFor(snapshot.definition, rendered.stepKey),
        totalSteps,
        currentScreen: null,
      };
    }

    return {
      phase: "active",
      welcomeTitle: snapshot.definition.welcomeTitle,
      wizardVersionPublicId: snapshot.version.publicId,
      wizardVersionNumber: snapshot.version.versionNumber,
      rowVersion: progressRow.rowVersion,
      status: "in_progress",
      blockedCode: null,
      blockedStepKey: null,
      stepNumber: visibleStepNumberFor(snapshot.definition, rendered.screen.stepKey),
      totalSteps,
      currentScreen: rendered.screen,
    };
  }

  return {
    async state(principal): Promise<OnboardingRunnerState> {
      return db.transaction(async (tx) => {
        const current = await deps.services.identity.sessions.assertCurrent(principal, tx, {
          lock: "share",
        });
        if (current.role !== "customer") {
          throw forbidden("ROLE_NOT_PERMITTED");
        }

        const firstPending: TransitionStep | undefined = current.pendingSteps[0];
        const disallowedEarlySteps: ReadonlySet<TransitionStep> = new Set([
          "verify_email",
          "mfa_challenge",
          "change_password",
        ]);
        if (firstPending && disallowedEarlySteps.has(firstPending)) {
          throw forbidden("TRANSITION_STEP_NOT_AVAILABLE");
        }

        const snapshot = await loadActiveWizard(tx, { lockHeadShared: true });
        if (!snapshot || !(await audienceApplies(tx, principal.userId, snapshot))) {
          if (firstPending && WELCOME_PRE_MFA_STEPS.has(firstPending)) {
            throw forbidden("TRANSITION_STEP_NOT_AVAILABLE");
          }
          return {
            phase: "not_required",
            welcomeTitle: snapshot?.definition.welcomeTitle ?? DEFAULT_WELCOME_TITLE,
          };
        }

        if (firstPending === "enroll_mfa" || firstPending === "acknowledge_recovery_codes") {
          const mfaIndex = findMfaIndex(snapshot.definition);
          if (mfaIndex < 0) {
            throw forbidden("TRANSITION_STEP_NOT_AVAILABLE");
          }
          const mfaStep = snapshot.definition.steps[mfaIndex];
          if (!mfaStep || mfaStep.type !== "mfa") {
            throw forbidden("TRANSITION_STEP_NOT_AVAILABLE");
          }
          const preMfaSlides = snapshot.definition.steps
            .slice(0, mfaIndex)
            .filter((s): s is Extract<OnboardingStep, { type: "info" }> => s.type === "info")
            .map((s) => ({
              stepKey: s.key,
              title: s.title,
              body: s.body,
              highlights: [...s.highlights],
              buttonLabel: s.buttonLabel,
            }));

          return {
            phase: "pre_mfa",
            welcomeTitle: snapshot.definition.welcomeTitle,
            wizardVersionPublicId: snapshot.version.publicId,
            wizardVersionNumber: snapshot.version.versionNumber,
            mfaPendingStep: firstPending,
            preMfaSlides,
            mfaStep: {
              stepKey: mfaStep.key,
              intro: mfaStep.intro,
            },
            mfaStepNumber: preMfaSlides.length + 1,
            totalSteps: countCustomerVisibleSteps(snapshot.definition),
          };
        }

        if (firstPending !== "complete_onboarding") {
          return {
            phase: "not_required",
            welcomeTitle: snapshot.definition.welcomeTitle,
          };
        }

        const [progressRow] = await tx
          .select()
          .from(onboardingProgress)
          .where(
            and(
              eq(onboardingProgress.userId, principal.userId),
              eq(onboardingProgress.versionId, snapshot.version.id),
            ),
          )
          .limit(1);

        if (!progressRow) {
          return {
            phase: "needs_enter",
            welcomeTitle: snapshot.definition.welcomeTitle,
            wizardVersionPublicId: snapshot.version.publicId,
            wizardVersionNumber: snapshot.version.versionNumber,
          };
        }

        return buildActiveStateViewInTx(tx, principal, snapshot, progressRow);
      });
    },

    async enter(principal, input): Promise<OnboardingRunnerState> {
      return writeTx(async (tx) => {
        const gate = await deps.services.identity.transitions.assertCurrentStepInTx(
          principal,
          ["complete_onboarding"],
          tx,
          { lock: "update" },
        );
        if (gate.role !== "customer") {
          throw forbidden("ROLE_NOT_PERMITTED");
        }

        const preMfaCompletedInSession = await didCompletePreMfaInCurrentSession(
          tx,
          principal,
          gate.mfaVerifiedAt,
        );

        const snapshot = await loadActiveWizard(tx, { lockHeadShared: true });
        if (!snapshot || !(await audienceApplies(tx, principal.userId, snapshot))) {
          return {
            phase: "not_required",
            welcomeTitle: snapshot?.definition.welcomeTitle ?? DEFAULT_WELCOME_TITLE,
          };
        }

        if (
          input?.wizardVersionPublicId !== undefined &&
          input.wizardVersionPublicId !== snapshot.version.publicId
        ) {
          throw conflict(
            "ONBOARDING_VERSION_CHANGED",
            "A newer version of the welcome wizard was published. Reloading the updated steps.",
          );
        }

        const now = clock.now();
        const correlationId = currentCorrelation(ulid(now.getTime()));

        const [existing] = await tx
          .select()
          .from(onboardingProgress)
          .where(
            and(
              eq(onboardingProgress.userId, principal.userId),
              eq(onboardingProgress.versionId, snapshot.version.id),
            ),
          )
          .limit(1)
          .for("update");

        const isNewProgress = !existing;
        const stepResults: OnboardingStepResultRecord[] = existing
          ? [...existing.stepResults]
          : [];

        const initialStepKey = snapshot.definition.steps[0]?.key ?? "welcome";
        const initialStepType = snapshot.definition.steps[0]?.type ?? "info";

        let startIndex = 0;
        if (existing && existing.currentStepKey && existing.state === "in_progress") {
          const currentIdx = snapshot.definition.steps.findIndex(
            (s) => s.key === existing.currentStepKey,
          );
          if (currentIdx >= 0) {
            startIndex = currentIdx;
          }
        } else if (existing && existing.currentStepKey && existing.state === "declined") {
          const declinedIdx = snapshot.definition.steps.findIndex(
            (s) => s.key === existing.currentStepKey,
          );
          if (declinedIdx >= 0) {
            startIndex = declinedIdx;
          }
        }

        if (isNewProgress) {
          await audit.record(
            {
              category: "business",
              eventName: "onboarding.started",
              action: "start",
              outcome: "completed",
              actor: { userId: principal.userId, role: "customer" },
              resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
              correlationId,
              attributes: {
                wizard_version: snapshot.version.versionNumber,
                wizard_version_public_id: snapshot.version.publicId,
                step_key: initialStepKey,
              },
              safeCounts: {
                total_visible_steps: countCustomerVisibleSteps(snapshot.definition),
              },
            },
            tx,
          );
        }

        const walk = await walkForwardFromIndexInTx(
          tx,
          principal,
          snapshot,
          startIndex,
          stepResults,
          {
            stepKey: initialStepKey,
            stepType: initialStepType,
            policyPublicId: null,
            policyVersion: null,
            acceptancePublicId: null,
          },
          correlationId,
          now,
          {
            passOverPreMfaInfo: preMfaCompletedInSession,
            resumeTargetKey: existing?.currentStepKey ?? null,
          },
        );

        const nextState = walk.outcome === "completed" ? "completed" : "in_progress";
        const nextStepKey =
          walk.outcome === "completed" ? null : walk.stepKey;
        const completedAt = walk.outcome === "completed" ? now : null;

        let savedRow: typeof onboardingProgress.$inferSelect;
        if (!existing) {
          const progressPublicId = ulid(now.getTime());
          const [hdr] = await tx.insert(onboardingProgress).values({
            publicId: progressPublicId,
            userId: principal.userId,
            versionId: snapshot.version.id,
            versionNumber: snapshot.version.versionNumber,
            state: nextState,
            currentStepKey: nextStepKey,
            stepResults,
            startedAt: now,
            completedAt,
            declinedAt: null,
            rowVersion: 1,
            createdAt: now,
            updatedAt: now,
          });
          const insertedId = Number((hdr as { insertId?: number | bigint }).insertId);
          savedRow = {
            id: insertedId,
            publicId: progressPublicId,
            userId: principal.userId,
            versionId: snapshot.version.id,
            versionNumber: snapshot.version.versionNumber,
            state: nextState,
            currentStepKey: nextStepKey,
            stepResults,
            startedAt: now,
            completedAt,
            declinedAt: null,
            rowVersion: 1,
            createdAt: now,
            updatedAt: now,
          };
        } else {
          const changed =
            existing.state !== nextState ||
            existing.currentStepKey !== nextStepKey ||
            existing.stepResults.length !== stepResults.length;
          const nextRowVersion = changed ? existing.rowVersion + 1 : existing.rowVersion;
          if (changed) {
            await tx
              .update(onboardingProgress)
              .set({
                state: nextState,
                currentStepKey: nextStepKey,
                stepResults,
                completedAt: completedAt ?? existing.completedAt,
                declinedAt: null,
                rowVersion: nextRowVersion,
                updatedAt: now,
              })
              .where(eq(onboardingProgress.id, existing.id));
          }
          savedRow = {
            ...existing,
            state: nextState,
            currentStepKey: nextStepKey,
            stepResults,
            completedAt: completedAt ?? existing.completedAt,
            declinedAt: null,
            rowVersion: nextRowVersion,
            updatedAt: changed ? now : existing.updatedAt,
          };
        }

        if (walk.outcome === "completed" && existing?.state !== "completed") {
          await audit.record(
            {
              category: "business",
              eventName: "onboarding.completed",
              action: "complete",
              outcome: "completed",
              actor: { userId: principal.userId, role: "customer" },
              resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
              correlationId,
              attributes: {
                wizard_version: snapshot.version.versionNumber,
                wizard_version_public_id: snapshot.version.publicId,
              },
              safeCounts: {
                completed_steps: stepResults.filter((r) =>
                  ["completed", "passed_over", "queued", "skipped"].includes(r.outcome),
                ).length,
              },
            },
            tx,
          );
        }

        return buildActiveStateViewInTx(tx, principal, snapshot, savedRow, {
          forceBlockedStepKey: walk.outcome === "blocked" ? walk.stepKey : null,
        });
      });
    },

    async advance(principal, input): Promise<OnboardingRunnerState> {
      let mismatchVersionPublicId: string | undefined;
      try {
        return await writeTx(async (tx) => {
          const gate = await deps.services.identity.transitions.assertCurrentStepInTx(
            principal,
            ["complete_onboarding"],
            tx,
            { lock: "update" },
          );
          if (gate.role !== "customer") {
            throw forbidden("ROLE_NOT_PERMITTED");
          }

          const snapshot = await loadActiveWizard(tx, { lockHeadShared: true });
          if (!snapshot || !(await audienceApplies(tx, principal.userId, snapshot))) {
            return {
              phase: "not_required",
              welcomeTitle: snapshot?.definition.welcomeTitle ?? DEFAULT_WELCOME_TITLE,
            };
          }

          if (input.wizardVersionPublicId !== snapshot.version.publicId) {
            throw conflict(
              "ONBOARDING_VERSION_CHANGED",
              "A newer version of the welcome wizard was published. Reloading the updated steps.",
            );
          }

          const [progressRow] = await tx
            .select()
            .from(onboardingProgress)
            .where(
              and(
                eq(onboardingProgress.userId, principal.userId),
                eq(onboardingProgress.versionId, snapshot.version.id),
              ),
            )
            .limit(1)
            .for("update");

          if (
            !progressRow ||
            progressRow.state === "completed" ||
            progressRow.rowVersion !== input.expectedRowVersion ||
            progressRow.currentStepKey !== input.stepKey
          ) {
            throw conflict(
              "ONBOARDING_STEP_CHANGED",
              "Your setup progress was updated. Reloading the current step.",
            );
          }

          const stepIndex = snapshot.definition.steps.findIndex((s) => s.key === input.stepKey);
          const step = stepIndex >= 0 ? snapshot.definition.steps[stepIndex] : undefined;
          // R13: the `mfa` step is completed by Continue only while it is the current step (the walk stops there
          // only for e-mail / both accounts); identity's challenge and enrolment gates are untouched.
          if (!step || step.type === "automation") {
            throw conflict(
              "ONBOARDING_STEP_CHANGED",
              "Your setup progress was updated. Reloading the current step.",
            );
          }

          const now = clock.now();
          const correlationId = currentCorrelation(ulid(now.getTime()));
          const stepResults: OnboardingStepResultRecord[] = [...progressRow.stepResults];
          const alreadyCompletedThisStep = hasStepOutcome(stepResults, step.key, [
            "completed",
            "passed_over",
          ]);

          let completionContext: StepCompletionContext = {
            stepKey: step.key,
            stepType: step.type,
            policyPublicId: null,
            policyVersion: null,
            acceptancePublicId: null,
          };

          if (step.type === "policy" || step.type === "custom_acceptance") {
            if (!input.policyVersionPublicId || !input.contentHash) {
              throw validation(
                "POLICY_PROOF_REQUIRED",
                "Policy version and content digest are required to accept this policy.",
              );
            }

            const { byKey } = await evaluatePoliciesForDefinition(
              tx,
              principal.userId,
              snapshot.definition,
              true,
            );
            const evaluated = lookupEvaluatedStep(byKey, step);
            if (!evaluated || !evaluated.available || !evaluated.policy) {
              await recordBlockedUnavailableInTx(tx, principal, snapshot, step, correlationId);
              return buildActiveStateViewInTx(tx, principal, snapshot, progressRow, {
                forceBlockedStepKey: step.key,
              });
            }

            if (
              evaluated.policy.versionPublicId !== input.policyVersionPublicId ||
              evaluated.policy.contentHash !== input.contentHash
            ) {
              throw conflict(
                "POLICY_VERSION_CHANGED",
                "This policy was updated. Please review the latest version before continuing.",
              );
            }

            mismatchVersionPublicId = evaluated.policy.versionPublicId;
            const expectedKind =
              step.type === "custom_acceptance" ? "custom_acceptance" : "standard";
            const acceptRes = await resolveCompliancePoliciesPort(deps).acceptOnboardingInTx(tx, {
              userId: principal.userId,
              actorRole: "customer",
              versionPublicId: evaluated.policy.versionPublicId,
              contentHash: evaluated.policy.contentHash,
              signatureMode: step.signatureMode,
              signerName: input.signerName,
              expectedKind,
            });
            mismatchVersionPublicId = undefined;

            const effectiveMode =
              acceptRes.effectiveMethod === "typed_signature" ? "typed_name" : "checkbox";

            if (!alreadyCompletedThisStep) {
              stepResults.push({
                wizardVersionNumber: snapshot.version.versionNumber,
                stepKey: step.key,
                stepType: step.type,
                outcome: "completed",
                recordedAt: now.toISOString(),
                acceptancePublicId: acceptRes.acceptancePublicId,
                signatureMode: effectiveMode,
                policyVersionNumber: acceptRes.versionNumber,
              });

              await audit.record(
                {
                  category: "business",
                  eventName: "onboarding.step_completed",
                  action: "complete_step",
                  outcome: "completed",
                  actor: { userId: principal.userId, role: "customer" },
                  resource: {
                    type: "user",
                    id: principal.userId,
                    publicId: principal.userPublicId,
                  },
                  correlationId,
                  attributes: {
                    wizard_version: snapshot.version.versionNumber,
                    wizard_version_public_id: snapshot.version.publicId,
                    step_key: step.key,
                    step_type: step.type,
                    policy_public_id: step.policyPublicId,
                    policy_version: acceptRes.versionNumber,
                    acceptance_public_id: acceptRes.acceptancePublicId,
                    signature_mode: effectiveMode,
                  },
                },
                tx,
              );
            }

            completionContext = {
              stepKey: step.key,
              stepType: step.type,
              policyPublicId: step.policyPublicId,
              policyVersion: acceptRes.versionNumber,
              acceptancePublicId: acceptRes.acceptancePublicId,
            };
          } else {
            // `info`, or the R13 information-only `mfa` step
            if (!alreadyCompletedThisStep) {
              stepResults.push({
                wizardVersionNumber: snapshot.version.versionNumber,
                stepKey: step.key,
                stepType: step.type,
                outcome: "completed",
                recordedAt: now.toISOString(),
              });

              await audit.record(
                {
                  category: "business",
                  eventName: "onboarding.step_completed",
                  action: "complete_step",
                  outcome: "completed",
                  actor: { userId: principal.userId, role: "customer" },
                  resource: {
                    type: "user",
                    id: principal.userId,
                    publicId: principal.userPublicId,
                  },
                  correlationId,
                  attributes: {
                    wizard_version: snapshot.version.versionNumber,
                    wizard_version_public_id: snapshot.version.publicId,
                    step_key: step.key,
                    step_type: step.type,
                    policy_public_id: null,
                    policy_version: null,
                    acceptance_public_id: null,
                    signature_mode: null,
                  },
                },
                tx,
              );
            }
          }

          const walk = await walkForwardFromIndexInTx(
            tx,
            principal,
            snapshot,
            stepIndex + 1,
            stepResults,
            completionContext,
            correlationId,
            now,
            { passOverPreMfaInfo: false },
          );

          const nextState = walk.outcome === "completed" ? "completed" : "in_progress";
          const nextStepKey = walk.outcome === "completed" ? null : walk.stepKey;
          const completedAt = walk.outcome === "completed" ? now : null;
          const nextRowVersion = progressRow.rowVersion + 1;

          await tx
            .update(onboardingProgress)
            .set({
              state: nextState,
              currentStepKey: nextStepKey,
              stepResults,
              completedAt,
              declinedAt: null,
              rowVersion: nextRowVersion,
              updatedAt: now,
            })
            .where(eq(onboardingProgress.id, progressRow.id));

          if (walk.outcome === "completed") {
            await audit.record(
              {
                category: "business",
                eventName: "onboarding.completed",
                action: "complete",
                outcome: "completed",
                actor: { userId: principal.userId, role: "customer" },
                resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
                correlationId,
                attributes: {
                  wizard_version: snapshot.version.versionNumber,
                  wizard_version_public_id: snapshot.version.publicId,
                },
                safeCounts: {
                  completed_steps: stepResults.filter((r) =>
                    ["completed", "passed_over", "queued", "skipped"].includes(r.outcome),
                  ).length,
                },
              },
              tx,
            );
          }

          const updatedProgress: typeof onboardingProgress.$inferSelect = {
            ...progressRow,
            state: nextState,
            currentStepKey: nextStepKey,
            stepResults,
            completedAt,
            declinedAt: null,
            rowVersion: nextRowVersion,
            updatedAt: now,
          };

          return buildActiveStateViewInTx(tx, principal, snapshot, updatedProgress, {
            forceBlockedStepKey: walk.outcome === "blocked" ? walk.stepKey : null,
          });
        });
      } catch (error) {
        if (mismatchVersionPublicId) {
          await resolveCompliancePoliciesPort(deps).recordOnboardingSignatureMismatch(
            { userId: principal.userId, role: "customer" },
            mismatchVersionPublicId,
            error,
          );
        }
        throw error;
      }
    },

    async goBack(principal, input): Promise<OnboardingRunnerState> {
      return writeTx(async (tx) => {
        const gate = await deps.services.identity.transitions.assertCurrentStepInTx(
          principal,
          ["complete_onboarding"],
          tx,
          { lock: "update" },
        );
        if (gate.role !== "customer") {
          throw forbidden("ROLE_NOT_PERMITTED");
        }

        const snapshot = await loadActiveWizard(tx, { lockHeadShared: true });
        if (!snapshot || !(await audienceApplies(tx, principal.userId, snapshot))) {
          return {
            phase: "not_required",
            welcomeTitle: snapshot?.definition.welcomeTitle ?? DEFAULT_WELCOME_TITLE,
          };
        }

        if (input.wizardVersionPublicId !== snapshot.version.publicId) {
          throw conflict(
            "ONBOARDING_VERSION_CHANGED",
            "A newer version of the welcome wizard was published. Reloading the updated steps.",
          );
        }

        const [progressRow] = await tx
          .select()
          .from(onboardingProgress)
          .where(
            and(
              eq(onboardingProgress.userId, principal.userId),
              eq(onboardingProgress.versionId, snapshot.version.id),
            ),
          )
          .limit(1)
          .for("update");

        if (
          !progressRow ||
          progressRow.state === "completed" ||
          progressRow.rowVersion !== input.expectedRowVersion ||
          progressRow.currentStepKey !== input.stepKey
        ) {
          throw conflict(
            "ONBOARDING_STEP_CHANGED",
            "Your setup progress was updated. Reloading the current step.",
          );
        }

        const currentIndex = snapshot.definition.steps.findIndex((s) => s.key === input.stepKey);
        const prevIdx =
          currentIndex >= 0
            ? previousBackTargetIndex(snapshot.definition, currentIndex, progressRow.stepResults)
            : -1;
        if (currentIndex < 0 || prevIdx < 0) {
          throw validation(
            "ONBOARDING_BACK_NOT_ALLOWED",
            "You cannot go back from this step.",
          );
        }

        const prevStep = snapshot.definition.steps[prevIdx]!;
        const now = clock.now();
        const nextRowVersion = progressRow.rowVersion + 1;

        await tx
          .update(onboardingProgress)
          .set({
            state: "in_progress",
            currentStepKey: prevStep.key,
            declinedAt: null,
            rowVersion: nextRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingProgress.id, progressRow.id));

        const updatedProgress: typeof onboardingProgress.$inferSelect = {
          ...progressRow,
          state: "in_progress",
          currentStepKey: prevStep.key,
          declinedAt: null,
          rowVersion: nextRowVersion,
          updatedAt: now,
        };

        return buildActiveStateViewInTx(tx, principal, snapshot, updatedProgress);
      });
    },

    async decline(principal, input): Promise<OnboardingRunnerDeclineResult> {
      return writeTx(async (tx) => {
        const gate = await deps.services.identity.transitions.assertCurrentStepInTx(
          principal,
          ["complete_onboarding"],
          tx,
          { lock: "update" },
        );
        if (gate.role !== "customer") {
          throw forbidden("ROLE_NOT_PERMITTED");
        }

        const snapshot = await loadActiveWizard(tx, { lockHeadShared: true });
        if (!snapshot || !(await audienceApplies(tx, principal.userId, snapshot))) {
          throw conflict(
            "ONBOARDING_VERSION_CHANGED",
            "The welcome wizard configuration changed. Reload to continue.",
          );
        }

        if (input.wizardVersionPublicId !== snapshot.version.publicId) {
          throw conflict(
            "ONBOARDING_VERSION_CHANGED",
            "A newer version of the welcome wizard was published. Reloading the updated steps.",
          );
        }

        const [progressRow] = await tx
          .select()
          .from(onboardingProgress)
          .where(
            and(
              eq(onboardingProgress.userId, principal.userId),
              eq(onboardingProgress.versionId, snapshot.version.id),
            ),
          )
          .limit(1)
          .for("update");

        if (
          !progressRow ||
          progressRow.state === "completed" ||
          progressRow.rowVersion !== input.expectedRowVersion ||
          progressRow.currentStepKey !== input.stepKey
        ) {
          throw conflict(
            "ONBOARDING_STEP_CHANGED",
            "Your setup progress was updated. Reloading the current step.",
          );
        }

        const stepIndex = snapshot.definition.steps.findIndex((s) => s.key === input.stepKey);
        const step = stepIndex >= 0 ? snapshot.definition.steps[stepIndex] : undefined;
        if (!step || (step.type !== "policy" && step.type !== "custom_acceptance")) {
          throw conflict(
            "ONBOARDING_STEP_CHANGED",
            "Your setup progress was updated. Reloading the current step.",
          );
        }

        const now = clock.now();
        const correlationId = currentCorrelation(ulid(now.getTime()));

        const { byKey } = await evaluatePoliciesForDefinition(
          tx,
          principal.userId,
          snapshot.definition,
          true,
        );
        const evaluated = lookupEvaluatedStep(byKey, step);
        if (!evaluated || !evaluated.available || !evaluated.policy) {
          await recordBlockedUnavailableInTx(tx, principal, snapshot, step, correlationId);
          const blockedState = await buildActiveStateViewInTx(
            tx,
            principal,
            snapshot,
            progressRow,
            { forceBlockedStepKey: step.key },
          );
          return { outcome: "stay", state: blockedState };
        }

        if (
          evaluated.policy.versionPublicId !== input.policyVersionPublicId ||
          evaluated.policy.contentHash !== input.contentHash
        ) {
          throw conflict(
            "POLICY_VERSION_CHANGED",
            "This policy was updated. Please review the latest version before choosing.",
          );
        }

        const sessionEnded = step.onDecline === "end_session";
        const declineRes = await resolveCompliancePoliciesPort(deps).recordOnboardingDeclineInTx(
          tx,
          {
            userId: principal.userId,
            actorRole: "customer",
            versionPublicId: evaluated.policy.versionPublicId,
            contentHash: evaluated.policy.contentHash,
            wizardVersion: snapshot.version.versionNumber,
            sessionEnded,
          },
        );

        const stepResults: OnboardingStepResultRecord[] = [...progressRow.stepResults];
        if (!declineRes.duplicate) {
          stepResults.push({
            wizardVersionNumber: snapshot.version.versionNumber,
            stepKey: step.key,
            stepType: step.type,
            outcome: "declined",
            recordedAt: now.toISOString(),
            declinePublicId: declineRes.declinePublicId,
            policyVersionNumber: declineRes.versionNumber,
          });
        }

        const nextRowVersion = progressRow.rowVersion + 1;
        await tx
          .update(onboardingProgress)
          .set({
            state: "declined",
            currentStepKey: step.key,
            stepResults,
            declinedAt: now,
            rowVersion: nextRowVersion,
            updatedAt: now,
          })
          .where(eq(onboardingProgress.id, progressRow.id));

        if (!declineRes.duplicate) {
          await audit.record(
            {
              category: "business",
              eventName: "onboarding.declined",
              action: "refuse",
              outcome: "refused",
              severity: "WARN",
              actor: { userId: principal.userId, role: "customer" },
              resource: { type: "user", id: principal.userId, publicId: principal.userPublicId },
              correlationId,
              attributes: {
                wizard_version: snapshot.version.versionNumber,
                wizard_version_public_id: snapshot.version.publicId,
                step_key: step.key,
                step_type: step.type,
                policy_public_id: step.policyPublicId,
                policy_version: declineRes.versionNumber,
                decline_public_id: declineRes.declinePublicId,
                on_decline: step.onDecline,
                session_ended: sessionEnded,
                duplicate: false,
              },
            },
            tx,
          );
        }

        if (sessionEnded) {
          await deps.services.identity.endSessionInTx(
            tx,
            principal.sessionId,
            "onboarding_declined",
            { source: "onboarding" },
          );
          await audit.record(
            {
              category: "security",
              eventName: "onboarding.session_ended",
              action: "revoke",
              outcome: "completed",
              severity: "WARN",
              reasonCode: "ONBOARDING_DECLINED",
              actor: { userId: principal.userId, role: "customer" },
              resource: { type: "session", publicId: principal.sessionId },
              correlationId,
              attributes: {
                wizard_version: snapshot.version.versionNumber,
                step_key: step.key,
                policy_public_id: step.policyPublicId,
                policy_version: declineRes.versionNumber,
              },
            },
            tx,
          );
          return {
            outcome: "session_ended",
            signedOutReason: "onboarding_declined",
          };
        }

        const updatedProgress: typeof onboardingProgress.$inferSelect = {
          ...progressRow,
          state: "declined",
          currentStepKey: step.key,
          stepResults,
          declinedAt: now,
          rowVersion: nextRowVersion,
          updatedAt: now,
        };

        const activeState = await buildActiveStateViewInTx(
          tx,
          principal,
          snapshot,
          updatedProgress,
        );
        return {
          outcome: "stay",
          state: activeState,
        };
      });
    },
  };
}
