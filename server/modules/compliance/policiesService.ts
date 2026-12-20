import { and, asc, count, desc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import type { UserRole } from "../../../shared/domain.js";
import { roleHasCapability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { conflict, DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import { getRequestContext } from "../../core/requestContext.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { writeSetting } from "../platform/index.js";
import { users } from "../identity/schema.js";
import { assertLiveActorInTx, denyComplianceAuthz, runComplianceTx } from "./actorAuth.js";
import { createAcceptanceLogService } from "./acceptanceLogService.js";
import { createAcceptedCopyReader, isAgreementGatePolicy, stampsAcceptedCopy, writeAcceptedCopyInTx, type AcceptedCopyView } from "./acceptedCopy.js";
import {
  decodeIdCursor,
  encodeIdCursor,
  hashPolicyContent,
  normalizePolicyBody,
} from "./domain.js";
import type { SignatureNameMatchResult } from "./acceptanceSchema.js";
import {
  type EffectiveTypedSignatureGateSnapshot,
  loadAccountDisplayName,
  parseOrderAgreementGateSnapshot,
  readOrderAgreementGateSnapshot,
  recordSignatureMismatchAuditIfNeeded,
  resolveEffectiveRequiresTypedSignature,
  verifyTypedSignatureInTx,
} from "./signatureNameCheck.js";

export {
  type EffectiveTypedSignatureGateSnapshot,
  parseOrderAgreementGateSnapshot,
  readOrderAgreementGateSnapshot,
  resolveEffectiveRequiresTypedSignature,
};
import {
  parseSignatureNameCheckSetting,
  SIGNATURE_NAME_CHECK,
  type SignatureNameCheckSetting,
} from "./settings.js";
import {
  policyAcceptedCopies,
  policyAcceptances,
  policyDeclines,
  policyDocuments,
  policyVersions,
  type PolicyAcceptanceMethod,
  type PolicyAudience,
  type PolicyContentFormat,
  type PolicyDocumentKind,
  type PolicyVersionStatus,
} from "./schema.js";

export interface PublishedPolicyView {
  documentPublicId: string;
  slug: string;
  title: string;
  audience: PolicyAudience;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  changeSummary: string | null;
  effectiveAt: Date;
  publishedAt: Date;
}

export interface RequiredPolicySummary {
  documentPublicId: string;
  slug: string;
  title: string;
  audience: PolicyAudience;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  changeSummary?: string | null;
  effectiveAt: Date;
  publishedAt: Date;
}

export interface PolicyAcceptanceEvidenceView {
  acceptancePublicId: string;
  documentPublicId: string;
  slug: string;
  title: string;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  versionContentHash: string;
  acceptedAt: Date;
  requestId: string;
  method: PolicyAcceptanceMethod;
  hasTypedSignature: boolean;
  signerNameMatch?: SignatureNameMatchResult | null;
  orderPublicId: string | null;
  origin: "portal" | "import";
  /** Increment 21 (R28): "available", "erased" after a purge, or null when no stamped copy exists (S23). */
  acceptedCopy?: "available" | "erased" | null;
}

export interface PolicyVersionAdminView {
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  status: PolicyVersionStatus;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  changeSummary: string | null;
  effectiveAt: Date;
  publishedAt: Date | null;
  origin: "portal" | "import";
  createdAt: Date;
}

export interface PolicyDocumentAdminSummary {
  documentPublicId: string;
  slug: string;
  title: string;
  kind: PolicyDocumentKind;
  audience: PolicyAudience;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  /** R25: the stored per-document flag. */
  stampAcceptedCopy: boolean;
  /** R25/S28: true when this is the enabled agreement-gate policy, so copies are made whatever the flag says. */
  stampedByAgreementGate: boolean;
  active: boolean;
  version: number;
  currentPublishedVersion: {
    versionPublicId: string;
    versionNumber: number;
    versionLabel: string;
    contentHash: string;
    effectiveAt: Date;
    publishedAt: Date | null;
  } | null;
  draftCount: number;
  publishedCount: number;
  updatedAt: Date;
}

export interface PolicyGateVersionView {
  id: number;
  publicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  effectiveAt: Date;
  publishedAt: Date | null;
}

export interface PolicyForGateView {
  documentId: number;
  documentPublicId: string;
  slug: string;
  title: string;
  audience: PolicyAudience;
  active: boolean;
  currentVersion: PolicyGateVersionView | null;
}

export interface PolicyWorkflowPhaseUsageView {
  workflowPublicId: string;
  workflowKey: string;
  workflowName: string;
  stageKey: string;
  stageName: string;
  status: "published" | "draft";
  versionNumber: number | null;
  draftPublicId: string | null;
  policyMode: "optional" | "required";
}

export type OnboardingSignatureMode = "checkbox" | "typed_name";

export interface PolicyWelcomeWizardUsageView {
  usedByEnabledPublished: boolean;
  usedByDisabledPublished: boolean;
  publishedVersionNumber: number | null;
  usedByDraft: boolean;
  stepLabels: string[];
}

export interface OnboardingPolicyChoice {
  documentPublicId: string;
  /** Alias matching `OnboardingPolicyOption.policyPublicId` for welcome-wizard callers. */
  policyPublicId: string;
  slug: string;
  title: string;
  kind: PolicyDocumentKind;
  audience: "all" | "customer";
  active: boolean;
  requiresAcceptance: boolean;
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: number;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  bodyText: string;
  contentHash: string;
  effectiveAt: Date;
  publishedAt: Date;
}

export interface EvaluateUserPolicyItemInput {
  policyPublicId: string;
  signatureMode: OnboardingSignatureMode;
  expectedKind?: PolicyDocumentKind | undefined;
}

export interface EvaluatedUserPolicyItem {
  policyPublicId: string;
  available: boolean;
  met: boolean;
  effectiveSignatureMode: OnboardingSignatureMode;
  policy: {
    documentPublicId: string;
    slug: string;
    title: string;
    kind: PolicyDocumentKind;
    requiresTypedSignature: boolean;
    versionPublicId: string;
    versionNumber: number;
    versionLabel: string;
    contentFormat: PolicyContentFormat;
    bodyText: string;
    contentHash: string;
    effectiveAt: Date;
    publishedAt: Date;
  } | null;
}

export interface AcceptOnboardingInput {
  userId: number;
  actorRole: "customer";
  versionPublicId: string;
  contentHash: string;
  signatureMode: OnboardingSignatureMode;
  signerName?: string | undefined;
  expectedKind?: PolicyDocumentKind | undefined;
}

export interface AcceptOnboardingResult {
  acceptancePublicId: string;
  documentPublicId: string;
  versionNumber: number;
  effectiveMethod: PolicyAcceptanceMethod;
  duplicate: boolean;
}

export interface RecordOnboardingDeclineInput {
  userId: number;
  actorRole: "customer";
  versionPublicId: string;
  contentHash: string;
  /** Wizard version number for `(userId, policyVersionId, wizardVersion)` deduplication; defaults to `0` if omitted. */
  wizardVersion?: number | undefined;
  sessionEnded: boolean;
}

export interface RecordOnboardingDeclineResult {
  declinePublicId: string;
  documentPublicId: string;
  versionNumber: number;
  duplicate: boolean;
}

export interface CreateCustomAcceptanceResult {
  documentPublicId: string;
  slug: string;
  title: string;
  kind: "custom_acceptance";
  requiresTypedSignature: boolean;
  versionPublicId: string;
  versionNumber: 1;
  versionLabel: string;
  contentFormat: PolicyContentFormat;
  contentHash: string;
  effectiveAt: Date;
  publishedAt: Date;
}

const EMPTY_WELCOME_WIZARD_USAGE: PolicyWelcomeWizardUsageView = {
  usedByEnabledPublished: false,
  usedByDisabledPublished: false,
  publishedVersionNumber: null,
  usedByDraft: false,
  stepLabels: [],
};

function deriveCustomAcceptanceBaseSlug(title: string): string {
  const cleaned = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const base = cleaned.length >= 2 ? cleaned.slice(0, 52).replace(/-+$/g, "") : "custom-acceptance";
  return base.length >= 2 ? base : "custom-acceptance";
}

async function assertAdminPoliciesReadCapability(
  deps: ModuleDeps,
  principal: SessionPrincipal,
  resource: { type: string; publicId?: string } = { type: "policy_document" },
): Promise<void> {
  if (principal.state !== "full" || principal.pendingSteps.length > 0) {
    await denyComplianceAuthz(deps, principal, "REMEDIATION_SESSION", resource);
  }
  if (!roleHasCapability(principal.role, "policies.manage")) {
    await denyComplianceAuthz(deps, principal, "CAPABILITY_NOT_GRANTED", resource);
  }
}

function audienceAppliesToRole(audience: PolicyAudience, role: "customer" | "staff" | "admin"): boolean {
  if (audience === "all") return true;
  if (audience === "customer") return role === "customer";
  return role === "staff" || role === "admin";
}

export interface PoliciesServiceHooks {
  onVersionPublished?: (
    tx: Tx,
    input: {
      documentId: number;
      versionId: number;
      publishedAt: Date;
      requiresAcceptance: boolean;
      active: boolean;
      kind?: PolicyDocumentKind;
      actor: { userId: number; role: "customer" | "staff" | "admin" };
    },
  ) => Promise<void>;
  assertRemediationPending?: (
    userId: number,
    role: "customer" | "staff" | "admin",
    versionPublicId: string,
    tx: Tx,
  ) => Promise<void>;
}

export function createPoliciesService(deps: ModuleDeps, hooks?: PoliciesServiceHooks) {
  async function loadActiveEffectivePublishedPolicies(
    dbOrTx: DbOrTx,
    now: Date,
    allowedAudiences?: readonly PolicyAudience[],
  ): Promise<
    Array<{
      doc: typeof policyDocuments.$inferSelect;
      ver: typeof policyVersions.$inferSelect;
    }>
  > {
    // Increment 12 (D3/Ruling 6): Global policy discovery, `/legal`, `/register`, customer `/policies`,
    // and global required-acceptance gating strictly isolate `kind = "standard"`.
    const docConds = [eq(policyDocuments.active, true), eq(policyDocuments.kind, "standard")];
    if (allowedAudiences && allowedAudiences.length > 0) {
      docConds.push(inArray(policyDocuments.audience, [...allowedAudiences]));
    }
    const docs = await dbOrTx
      .select()
      .from(policyDocuments)
      .where(and(...docConds))
      .orderBy(asc(policyDocuments.slug));
    if (docs.length === 0) return [];

    const docIds = docs.map((d) => d.id);
    const versions = await dbOrTx
      .select()
      .from(policyVersions)
      .where(
        and(
          inArray(policyVersions.documentId, docIds),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, now),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id));

    const latestByDoc = new Map<number, typeof policyVersions.$inferSelect>();
    for (const ver of versions) {
      if (!latestByDoc.has(ver.documentId)) {
        latestByDoc.set(ver.documentId, ver);
      }
    }

    const out: Array<{
      doc: typeof policyDocuments.$inferSelect;
      ver: typeof policyVersions.$inferSelect;
    }> = [];
    for (const doc of docs) {
      const ver = latestByDoc.get(doc.id);
      if (ver) out.push({ doc, ver });
    }
    return out;
  }

  /**
   * Lists currently active, effective published policies.
   * When called without `callerRole` (the public `/legal` and `/register` endpoints),
   * `audience = "staff"` documents are excluded in SQL before selecting or serializing.
   */
  async function listPublished(opts?: {
    callerRole?: "customer" | "staff" | "admin";
  }): Promise<PublishedPolicyView[]> {
    const now = deps.clock.now();
    const allowedAudiences: readonly PolicyAudience[] =
      !opts?.callerRole || opts.callerRole === "customer"
        ? ["all", "customer"]
        : ["all", "staff"];
    const [pairs, gateSnapshot] = await Promise.all([
      loadActiveEffectivePublishedPolicies(deps.db, now, allowedAudiences),
      readOrderAgreementGateSnapshot(deps),
    ]);
    return pairs.map(({ doc, ver }) => ({
      documentPublicId: doc.publicId,
      slug: doc.slug,
      title: doc.title,
      audience: doc.audience,
      requiresAcceptance: doc.requiresAcceptance,
      requiresTypedSignature: resolveEffectiveRequiresTypedSignature(doc, gateSnapshot),
      versionPublicId: ver.publicId,
      versionNumber: ver.versionNumber,
      versionLabel: ver.versionLabel,
      contentFormat: ver.contentFormat,
      bodyText: ver.bodyText,
      contentHash: ver.contentHash,
      changeSummary: ver.changeSummary,
      effectiveAt: ver.effectiveAt,
      publishedAt: ver.publishedAt ?? ver.effectiveAt,
    }));
  }

  async function resolveTargetRole(
    userId: number,
    explicitAudience: "customer" | "staff" | undefined,
    dbOrTx: DbOrTx,
  ): Promise<"customer" | "staff" | "admin"> {
    if (explicitAudience) return explicitAudience;
    const identitySvc = (deps.services as Partial<typeof deps.services>).identity;
    if (identitySvc && typeof identitySvc.getUser === "function") {
      const user = await identitySvc.getUser(userId, { tx: dbOrTx });
      if (user) return user.role;
    }
    const [row] = await dbOrTx.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.role ?? "customer";
  }

  async function requiredAcceptancesFor(
    userId: number,
    opts?: { audience?: "customer" | "staff"; tx?: DbOrTx },
  ): Promise<RequiredPolicySummary[]> {
    const dbOrTx = opts?.tx ?? deps.db;
    const now = deps.clock.now();
    const role = await resolveTargetRole(userId, opts?.audience, dbOrTx);
    const [activePairs, gateSnapshot] = await Promise.all([
      loadActiveEffectivePublishedPolicies(dbOrTx, now),
      readOrderAgreementGateSnapshot(deps, dbOrTx),
    ]);

    const applicable = activePairs.filter(
      ({ doc }) => doc.requiresAcceptance && audienceAppliesToRole(doc.audience, role),
    );
    if (applicable.length === 0) return [];

    const versionIds = applicable.map(({ ver }) => ver.id);
    // Only portal-originated acceptances count as live consent on this installation;
    // imported historical acceptances remain read-only history with provenance (architecture §6.6).
    const acceptedRows = await dbOrTx
      .select({
        policyVersionId: policyAcceptances.policyVersionId,
        versionContentHash: policyAcceptances.versionContentHash,
      })
      .from(policyAcceptances)
      .where(
        and(
          eq(policyAcceptances.userId, userId),
          inArray(policyAcceptances.policyVersionId, versionIds),
          eq(policyAcceptances.origin, "portal"),
        ),
      );

    const acceptedHashesByVersion = new Map<number, string>();
    for (const row of acceptedRows) {
      acceptedHashesByVersion.set(row.policyVersionId, row.versionContentHash);
    }

    return applicable
      .filter(({ ver }) => acceptedHashesByVersion.get(ver.id) !== ver.contentHash)
      .map(({ doc, ver }) => ({
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        audience: doc.audience,
        requiresTypedSignature: resolveEffectiveRequiresTypedSignature(doc, gateSnapshot),
        versionPublicId: ver.publicId,
        versionNumber: ver.versionNumber,
        versionLabel: ver.versionLabel,
        contentFormat: ver.contentFormat,
        bodyText: ver.bodyText,
        contentHash: ver.contentHash,
        changeSummary: ver.changeSummary ?? null,
        effectiveAt: ver.effectiveAt,
        publishedAt: ver.publishedAt ?? ver.effectiveAt,
      }));
  }

  async function assertRequiredPoliciesAccepted(
    userId: number,
    opts?: { audience?: "customer" | "staff"; tx?: DbOrTx },
  ): Promise<void> {
    const pending = await requiredAcceptancesFor(userId, opts);
    if (pending.length > 0) {
      throw new DomainError(
        "CONFLICT",
        "POLICY_ACCEPTANCE_REQUIRED",
        "Please review and accept the current required policies before continuing.",
        {
          pendingCount: pending.length,
          slugs: pending.map((p) => p.slug),
        },
      );
    }
  }

  async function myStatus(principal: SessionPrincipal): Promise<{
    published: PublishedPolicyView[];
    pendingRequired: RequiredPolicySummary[];
    acceptances: PolicyAcceptanceEvidenceView[];
    expectedSignerName: string | null;
  }> {
    const liveRole = await resolveTargetRole(principal.userId, undefined, deps.db);
    const [published, pendingRequired, rows, expectedSignerName] = await Promise.all([
      listPublished({ callerRole: liveRole }),
      requiredAcceptancesFor(principal.userId),
      deps.db
        .select({
          acceptance: policyAcceptances,
          doc: policyDocuments,
          ver: policyVersions,
        })
        .from(policyAcceptances)
        .innerJoin(policyDocuments, eq(policyAcceptances.documentId, policyDocuments.id))
        .innerJoin(policyVersions, eq(policyAcceptances.policyVersionId, policyVersions.id))
        .where(
          and(
            eq(policyAcceptances.userId, principal.userId),
            eq(policyDocuments.kind, "standard"),
          ),
        )
        .orderBy(desc(policyAcceptances.acceptedAt), desc(policyAcceptances.id))
        .limit(100),
      loadAccountDisplayName(deps, principal.userId, deps.db),
    ]);
    const copyRows = rows.length === 0 ? [] : await deps.db
      .select({ acceptanceId: policyAcceptedCopies.acceptanceId, erasedAt: policyAcceptedCopies.erasedAt })
      .from(policyAcceptedCopies)
      .where(inArray(policyAcceptedCopies.acceptanceId, rows.map(({ acceptance }) => acceptance.id)))
      // L-C4: ascending sequence, so the Map keeps the LATEST copy's state per acceptance.
      .orderBy(asc(policyAcceptedCopies.acceptanceId), asc(policyAcceptedCopies.sequence));
    const copyState = new Map(copyRows.map((row) => [row.acceptanceId, row.erasedAt ? "erased" as const : "available" as const]));

    return {
      published: published.filter((p) => audienceAppliesToRole(p.audience, principal.role)),
      pendingRequired,
      expectedSignerName,
      acceptances: rows.map(({ acceptance, doc, ver }) => ({
        acceptancePublicId: acceptance.publicId,
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        versionPublicId: ver.publicId,
        versionNumber: ver.versionNumber,
        versionLabel: ver.versionLabel,
        versionContentHash: acceptance.versionContentHash,
        acceptedAt: acceptance.acceptedAt,
        requestId: acceptance.requestId,
        method: acceptance.method,
        hasTypedSignature: acceptance.signerNameEnc !== null,
        signerNameMatch: acceptance.signerNameMatch ?? null,
        orderPublicId: acceptance.orderPublicId,
        origin: acceptance.origin,
        acceptedCopy: copyState.get(acceptance.id) ?? null,
      })),
    };
  }

  async function acceptPolicyInTx(
    tx: Tx,
    input: {
      userId: number;
      actorRole: "customer" | "staff" | "admin";
      resolvedOrderId: number | null;
      resolvedOrderPublicId: string | null;
      versionPublicId: string;
      contentHash: string;
      flow: "portal" | "registration" | "checkout";
      requestedMethod?: "portal_checkbox" | "typed_signature" | undefined;
      signerName?: string | undefined;
    },
  ): Promise<{ acceptancePublicId: string; duplicate: boolean }> {
    const now = deps.clock.now();

    const [ver] = await tx
      .select()
      .from(policyVersions)
      .where(eq(policyVersions.publicId, input.versionPublicId))
      .for("share")
      .limit(1);

    if (!ver || ver.status !== "published" || ver.origin !== "portal") {
      throw notFound("POLICY_VERSION_NOT_FOUND");
    }

    // Lock the parent document FOR SHARE so concurrent deactivation, audience edits,
    // or publication of a superseding version are serialized against this acceptance.
    const [doc] = await tx
      .select()
      .from(policyDocuments)
      .where(eq(policyDocuments.id, ver.documentId))
      .for("share")
      .limit(1);

    if (
      !doc ||
      !doc.active ||
      doc.kind !== "standard" ||
      !audienceAppliesToRole(doc.audience, input.actorRole)
    ) {
      throw notFound("POLICY_VERSION_NOT_FOUND");
    }

    if (ver.effectiveAt.getTime() > now.getTime()) {
      throw notFound("POLICY_VERSION_NOT_FOUND");
    }

    const [currentEffective] = await tx
      .select({ id: policyVersions.id })
      .from(policyVersions)
      .where(
        and(
          eq(policyVersions.documentId, doc.id),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, now),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id))
      .for("share")
      .limit(1);

    if (!currentEffective || currentEffective.id !== ver.id) {
      throw conflict(
        "POLICY_VERSION_SUPERSEDED",
        "A newer version of this policy is now effective. Please reload and review the current version.",
      );
    }

    if (ver.contentHash !== input.contentHash) {
      throw conflict(
        "POLICY_HASH_MISMATCH",
        "The policy text changed since this page was loaded. Please reload and review the current version.",
      );
    }

    const gateSnapshot = await readOrderAgreementGateSnapshot(deps, tx);
    const requiresTyped = resolveEffectiveRequiresTypedSignature(doc, gateSnapshot);
    let cleanedSignerName: string | null = null;
    let signerNameMatch: SignatureNameMatchResult | null = null;

    if (requiresTyped) {
      const verified = await verifyTypedSignatureInTx(deps, {
        tx,
        userId: input.userId,
        actorRole: input.actorRole,
        typedName: input.signerName,
        requiredErrorCode: "TYPED_SIGNATURE_REQUIRED",
        requiredErrorMessage: "Please enter your full name to sign this policy.",
        resource: { type: "policy_version", publicId: ver.publicId },
      });
      cleanedSignerName = verified.cleanedTypedName;
      signerNameMatch = verified.matchResult;
    }

    const reqCtx = getRequestContext();
    const requestId = reqCtx?.requestId ?? ulid(now.getTime());
    const sourceAddressPseudonym = reqCtx?.ipAddress
      ? deps.crypto.pseudonym(reqCtx.ipAddress, "compliance.policy_acceptance.ip")
      : null;

    const acceptancePublicId = ulid(now.getTime());
    // Derive method strictly on the server; allow upgrading to typed_signature when requested (e.g. D14 MNDA gate).
    const effectiveMethod: PolicyAcceptanceMethod = requiresTyped
      ? "typed_signature"
      : input.flow === "registration"
        ? "registration"
        : "portal_checkbox";
    const signerNameEnc =
      requiresTyped && cleanedSignerName
        ? deps.crypto.encrypt(cleanedSignerName, `policy_acceptances.signer_name:${acceptancePublicId}`)
        : null;

    // Exclusive no-op upsert on `cmp_pol_acc_usr_ver_orig_uq`: avoids absent-key gap locks across
    // distinct customers while acquiring X directly on an existing duplicate row (no S->X upgrade deadlock).
    await tx
      .insert(policyAcceptances)
      .values({
        publicId: acceptancePublicId,
        userId: input.userId,
        documentId: doc.id,
        policyVersionId: ver.id,
        versionContentHash: ver.contentHash,
        acceptedAt: now,
        requestId,
        sourceAddressPseudonym,
        method: effectiveMethod,
        context: input.flow,
        signerNameEnc,
        signerNameMatch,
        orderId: input.resolvedOrderId,
        orderPublicId: input.resolvedOrderPublicId,
        origin: "portal",
        createdAt: now,
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${policyAcceptances.id}` } });

    const [persisted] = await tx
      .select()
      .from(policyAcceptances)
      .where(
        and(
          eq(policyAcceptances.userId, input.userId),
          eq(policyAcceptances.policyVersionId, ver.id),
          eq(policyAcceptances.origin, "portal"),
        ),
      )
      .for("update")
      .limit(1);

    if (!persisted) {
      throw conflict("ACCEPTANCE_WRITE_CONFLICT", "Could not record policy acceptance. Please try again.");
    }

    if (persisted.publicId !== acceptancePublicId) {
      if (requiresTyped && persisted.method !== "typed_signature" && cleanedSignerName) {
        const upgradedEnc = deps.crypto.encrypt(
          cleanedSignerName,
          `policy_acceptances.signer_name:${persisted.publicId}`,
        );
        await tx
          .update(policyAcceptances)
          .set({
            method: "typed_signature",
            signerNameEnc: upgradedEnc,
            signerNameMatch,
            acceptedAt: now,
          })
          .where(eq(policyAcceptances.id, persisted.id));
        // Lead ruling: a typed signature is a new signing event; it gets its own copy (earlier copies stay as history).
        if (stampsAcceptedCopy(doc, gateSnapshot)) {
          await writeAcceptedCopyInTx(deps, tx, {
            acceptance: { id: persisted.id, userId: input.userId, acceptedAt: now, method: "typed_signature" },
            doc, ver, cleanedSignerName,
          });
        }
        return { acceptancePublicId: persisted.publicId, duplicate: false };
      }
      return { acceptancePublicId: persisted.publicId, duplicate: true };
    }

    // R25/R26: a NEW acceptance row of a stamped policy gets its copy in this transaction (failure fails the acceptance).
    if (stampsAcceptedCopy(doc, gateSnapshot)) {
      await writeAcceptedCopyInTx(deps, tx, {
        acceptance: { id: persisted.id, userId: input.userId, acceptedAt: persisted.acceptedAt, method: effectiveMethod },
        doc, ver, cleanedSignerName,
      });
    }

    await deps.audit.record(
      {
        category: "business",
        eventName: "policy.accepted",
        action: "accept",
        outcome: "completed",
        actor: { userId: input.userId, role: input.actorRole },
        resource: { type: "policy_acceptance", publicId: acceptancePublicId },
        attributes: {
          document_public_id: doc.publicId,
          version_public_id: ver.publicId,
          content_hash: ver.contentHash,
          method: effectiveMethod,
          context: input.flow,
          ...(signerNameMatch ? { signature_match: signerNameMatch } : {}),
          has_order_binding: input.resolvedOrderPublicId !== null,
        },
      },
      tx,
    );

    return { acceptancePublicId, duplicate: false };
  }

  async function accept(
    principal: SessionPrincipal,
    input: {
      versionPublicId: string;
      contentHash: string;
      method?: "portal_checkbox" | "typed_signature" | undefined;
      signerName?: string | undefined;
      orderPublicId?: string | undefined;
    },
  ): Promise<{ acceptancePublicId: string; duplicate: boolean }> {
    const resource = { type: "policy_version", publicId: input.versionPublicId };
    return runComplianceTx(
      deps,
      principal,
      resource,
      async (tx) => {
        const liveActor = await assertLiveActorInTx(deps, principal, tx);
        const livePrincipal: SessionPrincipal = { ...principal, role: liveActor.role };
        let resolvedOrderId: number | null = null;
        let resolvedOrderPublicId: string | null = null;
        if (input.orderPublicId) {
          const ordersSvc = (deps.services as Partial<typeof deps.services>).orders;
          if (!ordersSvc) {
            throw new DomainError("UNAVAILABLE", "ORDERS_UNAVAILABLE", "Order verification is temporarily unavailable.");
          }
          const orderView = await ordersSvc.assertCanReadOrder(livePrincipal, input.orderPublicId, { tx });
          resolvedOrderId = orderView.id;
          resolvedOrderPublicId = orderView.publicId;
        }
        return acceptPolicyInTx(tx, {
          userId: liveActor.userId,
          actorRole: liveActor.role,
          resolvedOrderId,
          resolvedOrderPublicId,
          versionPublicId: input.versionPublicId,
          contentHash: input.contentHash,
          flow: "portal",
          requestedMethod: input.method,
          signerName: input.signerName,
        });
      },
      {
        onRefusalAfterRollback: async (err) => {
          await recordSignatureMismatchAuditIfNeeded(
            deps,
            { userId: principal.userId, role: principal.role },
            resource,
            err,
          );
        },
      },
    );
  }

  /**
   * Increment 06 D13: Narrow remediation acceptance endpoint when `pendingSteps[0] === "accept_policy"`.
   * Verifies inside `tx` that `versionPublicId` is genuinely pending enforcement for the live actor.
   */
  async function acceptRemediation(
    principal: SessionPrincipal,
    input: {
      versionPublicId: string;
      contentHash: string;
      method?: "portal_checkbox" | "typed_signature" | undefined;
      signerName?: string | undefined;
    },
  ): Promise<{ acceptancePublicId: string; duplicate: boolean }> {
    const resource = { type: "policy_version", publicId: input.versionPublicId };
    return runComplianceTx(
      deps,
      principal,
      resource,
      async (tx) => {
        const liveActor = await assertLiveActorInTx(deps, principal, tx, undefined, {
          allowPolicyRemediation: true,
        });
        if (!hooks?.assertRemediationPending) {
          throw new DomainError(
            "UNAVAILABLE",
            "POLICY_ENFORCEMENT_UNAVAILABLE",
            "Policy remediation verification is temporarily unavailable.",
          );
        }
        await hooks.assertRemediationPending(
          liveActor.userId,
          liveActor.role,
          input.versionPublicId,
          tx,
        );
        return acceptPolicyInTx(tx, {
          userId: liveActor.userId,
          actorRole: liveActor.role,
          resolvedOrderId: null,
          resolvedOrderPublicId: null,
          versionPublicId: input.versionPublicId,
          contentHash: input.contentHash,
          flow: "portal",
          requestedMethod: input.method,
          signerName: input.signerName,
        });
      },
      {
        onRefusalAfterRollback: async (err) => {
          await recordSignatureMismatchAuditIfNeeded(
            deps,
            { userId: principal.userId, role: principal.role },
            resource,
            err,
          );
        },
      },
    );
  }

  async function recordRegistrationAcceptances(
    input: {
      userId: number;
      items: readonly { versionPublicId: string; contentHash: string; signerName?: string }[];
    },
    opts?: { tx?: Tx },
  ): Promise<{ recorded: number }> {
    const run = async (tx: Tx) => {
      let recorded = 0;
      for (const item of input.items) {
        const res = await acceptPolicyInTx(tx, {
          userId: input.userId,
          actorRole: "customer",
          resolvedOrderId: null,
          resolvedOrderPublicId: null,
          versionPublicId: item.versionPublicId,
          contentHash: item.contentHash,
          flow: "registration",
          signerName: item.signerName,
        });
        if (!res.duplicate) recorded += 1;
      }
      return { recorded };
    };
    if (opts?.tx) return run(opts.tx);
    return deps.db.transaction(run);
  }

  async function recordCheckoutAcceptances(
    input: {
      principal: SessionPrincipal;
      orderId?: number | undefined;
      orderPublicId?: string | undefined;
      items: readonly { versionPublicId: string; contentHash: string; signerName?: string | undefined }[];
    },
    tx: Tx,
  ): Promise<{ recorded: number }> {
    const liveActor = await assertLiveActorInTx(deps, input.principal, tx);
    const livePrincipal: SessionPrincipal = { ...input.principal, role: liveActor.role };
    let resolvedOrderId: number | null = input.orderId ?? null;
    let resolvedOrderPublicId: string | null = input.orderPublicId ?? null;
    if (input.orderPublicId) {
      const ordersSvc = (deps.services as Partial<typeof deps.services>).orders;
      if (!ordersSvc) {
        throw new DomainError("UNAVAILABLE", "ORDERS_UNAVAILABLE", "Order verification is temporarily unavailable.");
      }
      const orderView = await ordersSvc.assertCanReadOrder(livePrincipal, input.orderPublicId, { tx });
      resolvedOrderId = orderView.id;
      resolvedOrderPublicId = orderView.publicId;
    }
    let recorded = 0;
    for (const item of input.items) {
      const res = await acceptPolicyInTx(tx, {
        userId: liveActor.userId,
        actorRole: liveActor.role,
        resolvedOrderId,
        resolvedOrderPublicId,
        versionPublicId: item.versionPublicId,
        contentHash: item.contentHash,
        flow: "checkout",
        signerName: item.signerName,
      });
      if (!res.duplicate) recorded += 1;
    }
    return { recorded };
  }

  /* ---------------------------------------- welcome wizard ports (Increment 12) */

  async function listOnboardingPolicyChoices(opts?: {
    kind?: PolicyDocumentKind | undefined;
    tx?: DbOrTx | undefined;
    lockShared?: boolean | undefined;
  }): Promise<OnboardingPolicyChoice[]> {
    const dbOrTx = opts?.tx ?? deps.db;
    const now = deps.clock.now();
    const conds = [
      eq(policyDocuments.active, true),
      inArray(policyDocuments.audience, ["all", "customer"]),
    ];
    if (opts?.kind) {
      conds.push(eq(policyDocuments.kind, opts.kind));
    }

    const docQuery = dbOrTx
      .select()
      .from(policyDocuments)
      .where(and(...conds))
      .orderBy(asc(policyDocuments.slug));
    const docs = opts?.lockShared ? await docQuery.for("share") : await docQuery;
    if (docs.length === 0) return [];

    const docIds = docs.map((d) => d.id);
    const verQuery = dbOrTx
      .select()
      .from(policyVersions)
      .where(
        and(
          inArray(policyVersions.documentId, docIds),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, now),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id));
    const versions = opts?.lockShared ? await verQuery.for("share") : await verQuery;

    const latestByDoc = new Map<number, typeof policyVersions.$inferSelect>();
    for (const ver of versions) {
      if (!latestByDoc.has(ver.documentId)) {
        latestByDoc.set(ver.documentId, ver);
      }
    }

    const gateSnapshot = await readOrderAgreementGateSnapshot(deps, dbOrTx);
    const choices: OnboardingPolicyChoice[] = [];
    for (const doc of docs) {
      const ver = latestByDoc.get(doc.id);
      if (!ver) continue;
      if (doc.audience !== "all" && doc.audience !== "customer") continue;
      const effectiveRequiresTyped =
        doc.kind === "standard"
          ? resolveEffectiveRequiresTypedSignature(doc, gateSnapshot)
          : doc.requiresTypedSignature;
      choices.push({
        documentPublicId: doc.publicId,
        policyPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        kind: doc.kind,
        audience: doc.audience,
        active: doc.active,
        requiresAcceptance: doc.requiresAcceptance,
        requiresTypedSignature: effectiveRequiresTyped,
        versionPublicId: ver.publicId,
        versionNumber: ver.versionNumber,
        versionLabel: ver.versionLabel,
        contentFormat: ver.contentFormat,
        bodyText: ver.bodyText,
        contentHash: ver.contentHash,
        effectiveAt: ver.effectiveAt,
        publishedAt: ver.publishedAt ?? ver.effectiveAt,
      });
    }
    return choices;
  }

  async function evaluateUserPolicySet(input: {
    userId: number;
    items: readonly EvaluateUserPolicyItemInput[];
    tx?: DbOrTx | undefined;
    lockShared?: boolean | undefined;
  }): Promise<{ items: EvaluatedUserPolicyItem[]; expectedSignerName: string | null }> {
    const dbOrTx = input.tx ?? deps.db;
    if (input.items.length === 0) {
      return { items: [], expectedSignerName: null };
    }

    const now = deps.clock.now();
    const publicIds = [...new Set(input.items.map((it) => it.policyPublicId))];
    const docQuery = dbOrTx
      .select()
      .from(policyDocuments)
      .where(inArray(policyDocuments.publicId, publicIds));
    const docs = input.lockShared ? await docQuery.for("share") : await docQuery;
    const docsByPublicId = new Map(docs.map((d) => [d.publicId, d]));

    const eligibleDocs = docs.filter(
      (d) => d.active && (d.audience === "all" || d.audience === "customer"),
    );

    const latestByDocId = new Map<number, typeof policyVersions.$inferSelect>();
    if (eligibleDocs.length > 0) {
      const verQuery = dbOrTx
        .select()
        .from(policyVersions)
        .where(
          and(
            inArray(
              policyVersions.documentId,
              eligibleDocs.map((d) => d.id),
            ),
            eq(policyVersions.status, "published"),
            eq(policyVersions.origin, "portal"),
            lte(policyVersions.effectiveAt, now),
          ),
        )
        .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id));
      const versions = input.lockShared ? await verQuery.for("share") : await verQuery;
      for (const ver of versions) {
        if (!latestByDocId.has(ver.documentId)) {
          latestByDocId.set(ver.documentId, ver);
        }
      }
    }

    const currentVersionIds = [...latestByDocId.values()].map((v) => v.id);
    const acceptedByVersionId = new Map<
      number,
      {
        versionContentHash: string;
        method: PolicyAcceptanceMethod;
        hasTypedSignature: boolean;
      }
    >();

    if (currentVersionIds.length > 0) {
      const acceptedRows = await dbOrTx
        .select({
          policyVersionId: policyAcceptances.policyVersionId,
          versionContentHash: policyAcceptances.versionContentHash,
          method: policyAcceptances.method,
          signerNameEnc: policyAcceptances.signerNameEnc,
        })
        .from(policyAcceptances)
        .where(
          and(
            eq(policyAcceptances.userId, input.userId),
            inArray(policyAcceptances.policyVersionId, currentVersionIds),
            eq(policyAcceptances.origin, "portal"),
          ),
        );
      for (const row of acceptedRows) {
        acceptedByVersionId.set(row.policyVersionId, {
          versionContentHash: row.versionContentHash,
          method: row.method,
          hasTypedSignature: row.signerNameEnc !== null,
        });
      }
    }

    const [gateSnapshot, expectedSignerName] = await Promise.all([
      readOrderAgreementGateSnapshot(deps, dbOrTx),
      loadAccountDisplayName(deps, input.userId, dbOrTx),
    ]);

    const evaluated: EvaluatedUserPolicyItem[] = input.items.map((item) => {
      const doc = docsByPublicId.get(item.policyPublicId);
      if (
        !doc ||
        !doc.active ||
        (doc.audience !== "all" && doc.audience !== "customer") ||
        (item.expectedKind !== undefined && doc.kind !== item.expectedKind)
      ) {
        return {
          policyPublicId: item.policyPublicId,
          available: false,
          met: false,
          effectiveSignatureMode: item.signatureMode,
          policy: null,
        };
      }

      const ver = latestByDocId.get(doc.id);
      if (!ver) {
        return {
          policyPublicId: item.policyPublicId,
          available: false,
          met: false,
          effectiveSignatureMode: item.signatureMode,
          policy: null,
        };
      }

      const docRequiresTyped =
        doc.kind === "standard"
          ? resolveEffectiveRequiresTypedSignature(doc, gateSnapshot)
          : doc.requiresTypedSignature;
      const effectiveSignatureMode: OnboardingSignatureMode =
        item.signatureMode === "typed_name" || docRequiresTyped ? "typed_name" : "checkbox";

      const accepted = acceptedByVersionId.get(ver.id);
      const hashMatches = Boolean(accepted && accepted.versionContentHash === ver.contentHash);
      // Security Ruling 4: a step needing a typed name is satisfied ONLY by stored typed evidence;
      // a checkbox acceptance never satisfies a typed-signature requirement.
      const met =
        hashMatches &&
        (effectiveSignatureMode === "typed_name"
          ? accepted!.method === "typed_signature" && accepted!.hasTypedSignature
          : true);

      return {
        policyPublicId: item.policyPublicId,
        available: true,
        met,
        effectiveSignatureMode,
        policy: {
          documentPublicId: doc.publicId,
          slug: doc.slug,
          title: doc.title,
          kind: doc.kind,
          requiresTypedSignature: docRequiresTyped,
          versionPublicId: ver.publicId,
          versionNumber: ver.versionNumber,
          versionLabel: ver.versionLabel,
          contentFormat: ver.contentFormat,
          bodyText: ver.bodyText,
          contentHash: ver.contentHash,
          effectiveAt: ver.effectiveAt,
          publishedAt: ver.publishedAt ?? ver.effectiveAt,
        },
      };
    });

    return { items: evaluated, expectedSignerName };
  }

  async function acceptOnboardingInTx(
    tx: Tx,
    input: AcceptOnboardingInput,
  ): Promise<AcceptOnboardingResult> {
    const now = deps.clock.now();

    const [ver] = await tx
      .select()
      .from(policyVersions)
      .where(eq(policyVersions.publicId, input.versionPublicId))
      .for("share")
      .limit(1);

    if (!ver || ver.status !== "published" || ver.origin !== "portal") {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    const [doc] = await tx
      .select()
      .from(policyDocuments)
      .where(eq(policyDocuments.id, ver.documentId))
      .for("share")
      .limit(1);

    if (
      !doc ||
      !doc.active ||
      (doc.audience !== "all" && doc.audience !== "customer") ||
      (input.expectedKind !== undefined && doc.kind !== input.expectedKind)
    ) {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    const [currentEffective] = await tx
      .select({ id: policyVersions.id })
      .from(policyVersions)
      .where(
        and(
          eq(policyVersions.documentId, doc.id),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, now),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id))
      .for("share")
      .limit(1);

    if (!currentEffective) {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    if (
      ver.effectiveAt.getTime() > now.getTime() ||
      currentEffective.id !== ver.id ||
      ver.contentHash !== input.contentHash
    ) {
      throw conflict(
        "POLICY_VERSION_CHANGED",
        "This policy was updated since this screen loaded. Please review the current version.",
      );
    }

    const gateSnapshot = await readOrderAgreementGateSnapshot(deps, tx);
    const docRequiresTyped =
      doc.kind === "standard"
        ? resolveEffectiveRequiresTypedSignature(doc, gateSnapshot)
        : doc.requiresTypedSignature;
    const requiresTyped = input.signatureMode === "typed_name" || docRequiresTyped;

    let cleanedSignerName: string | null = null;
    let signerNameMatch: SignatureNameMatchResult | null = null;
    if (requiresTyped) {
      const verified = await verifyTypedSignatureInTx(deps, {
        tx,
        userId: input.userId,
        actorRole: input.actorRole,
        typedName: input.signerName,
        requiredErrorCode: "TYPED_SIGNATURE_REQUIRED",
        requiredErrorMessage: "Please enter your full name to sign this policy.",
        resource: { type: "policy_version", publicId: ver.publicId },
      });
      cleanedSignerName = verified.cleanedTypedName;
      signerNameMatch = verified.matchResult;
    }

    const reqCtx = getRequestContext();
    const requestId = reqCtx?.requestId ?? ulid(now.getTime());
    const sourceAddressPseudonym = reqCtx?.ipAddress
      ? deps.crypto.pseudonym(reqCtx.ipAddress, "compliance.policy_acceptance.ip")
      : null;

    const acceptancePublicId = ulid(now.getTime());
    const effectiveMethod: PolicyAcceptanceMethod = requiresTyped
      ? "typed_signature"
      : "portal_checkbox";
    const signerNameEnc =
      requiresTyped && cleanedSignerName
        ? deps.crypto.encrypt(cleanedSignerName, `policy_acceptances.signer_name:${acceptancePublicId}`)
        : null;

    // Exclusive no-op upsert on `cmp_pol_acc_usr_ver_orig_uq`: avoids absent-key gap locks across
    // distinct customers while acquiring X directly on an existing duplicate row (no S->X upgrade deadlock).
    await tx
      .insert(policyAcceptances)
      .values({
        publicId: acceptancePublicId,
        userId: input.userId,
        documentId: doc.id,
        policyVersionId: ver.id,
        versionContentHash: ver.contentHash,
        acceptedAt: now,
        requestId,
        sourceAddressPseudonym,
        method: effectiveMethod,
        context: "onboarding",
        signerNameEnc,
        signerNameMatch,
        orderId: null,
        orderPublicId: null,
        origin: "portal",
        createdAt: now,
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${policyAcceptances.id}` } });

    const [persisted] = await tx
      .select()
      .from(policyAcceptances)
      .where(
        and(
          eq(policyAcceptances.userId, input.userId),
          eq(policyAcceptances.policyVersionId, ver.id),
          eq(policyAcceptances.origin, "portal"),
        ),
      )
      .for("update")
      .limit(1);

    if (!persisted) {
      throw conflict("ACCEPTANCE_WRITE_CONFLICT", "Could not record policy acceptance. Please try again.");
    }

    if (persisted.publicId !== acceptancePublicId) {
      if (
        requiresTyped &&
        (persisted.method !== "typed_signature" || persisted.signerNameEnc === null) &&
        cleanedSignerName
      ) {
        const upgradedEnc = deps.crypto.encrypt(
          cleanedSignerName,
          `policy_acceptances.signer_name:${persisted.publicId}`,
        );
        await tx
          .update(policyAcceptances)
          .set({
            method: "typed_signature",
            signerNameEnc: upgradedEnc,
            signerNameMatch,
            acceptedAt: now,
          })
          .where(eq(policyAcceptances.id, persisted.id));
        // Lead ruling: the typed upgrade gets its own copy (welcome-wizard site).
        if (stampsAcceptedCopy(doc, gateSnapshot)) {
          await writeAcceptedCopyInTx(deps, tx, {
            acceptance: { id: persisted.id, userId: input.userId, acceptedAt: now, method: "typed_signature" },
            doc, ver, cleanedSignerName,
          });
        }

        await deps.audit.record(
          {
            category: "business",
            eventName: "policy.accepted",
            action: "accept",
            outcome: "completed",
            actor: { userId: input.userId, role: input.actorRole },
            resource: { type: "policy_acceptance", publicId: persisted.publicId },
            attributes: {
              document_public_id: doc.publicId,
              version_public_id: ver.publicId,
              version_number: ver.versionNumber,
              content_hash: ver.contentHash,
              method: "typed_signature",
              context: "onboarding",
              upgraded_from_checkbox: true,
              ...(signerNameMatch ? { signature_match: signerNameMatch } : {}),
              has_order_binding: false,
            },
          },
          tx,
        );

        return {
          acceptancePublicId: persisted.publicId,
          documentPublicId: doc.publicId,
          versionNumber: ver.versionNumber,
          effectiveMethod: "typed_signature",
          duplicate: false,
        };
      }

      return {
        acceptancePublicId: persisted.publicId,
        documentPublicId: doc.publicId,
        versionNumber: ver.versionNumber,
        effectiveMethod: persisted.method,
        duplicate: true,
      };
    }

    // R25/R26: welcome-wizard insert site (the wizard can also accept the agreement-gate policy).
    if (stampsAcceptedCopy(doc, gateSnapshot)) {
      await writeAcceptedCopyInTx(deps, tx, {
        acceptance: { id: persisted.id, userId: input.userId, acceptedAt: persisted.acceptedAt, method: effectiveMethod },
        doc, ver, cleanedSignerName,
      });
    }

    await deps.audit.record(
      {
        category: "business",
        eventName: "policy.accepted",
        action: "accept",
        outcome: "completed",
        actor: { userId: input.userId, role: input.actorRole },
        resource: { type: "policy_acceptance", publicId: acceptancePublicId },
        attributes: {
          document_public_id: doc.publicId,
          version_public_id: ver.publicId,
          version_number: ver.versionNumber,
          content_hash: ver.contentHash,
          method: effectiveMethod,
          context: "onboarding",
          ...(signerNameMatch ? { signature_match: signerNameMatch } : {}),
          has_order_binding: false,
        },
      },
      tx,
    );

    return {
      acceptancePublicId,
      documentPublicId: doc.publicId,
      versionNumber: ver.versionNumber,
      effectiveMethod,
      duplicate: false,
    };
  }

  async function recordOnboardingSignatureMismatch(
    actor: { userId: number; role: UserRole },
    versionPublicId: string,
    error: unknown,
  ): Promise<void> {
    if (error instanceof DomainError) {
      await recordSignatureMismatchAuditIfNeeded(
        deps,
        actor,
        { type: "policy_version", publicId: versionPublicId },
        error,
      );
    }
  }

  async function recordOnboardingDeclineInTx(
    tx: Tx,
    input: RecordOnboardingDeclineInput,
  ): Promise<RecordOnboardingDeclineResult> {
    const now = deps.clock.now();
    const wizardVersion = input.wizardVersion ?? 0;

    const [ver] = await tx
      .select()
      .from(policyVersions)
      .where(eq(policyVersions.publicId, input.versionPublicId))
      .for("share")
      .limit(1);

    if (!ver || ver.status !== "published" || ver.origin !== "portal") {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    const [doc] = await tx
      .select()
      .from(policyDocuments)
      .where(eq(policyDocuments.id, ver.documentId))
      .for("share")
      .limit(1);

    if (!doc || !doc.active || (doc.audience !== "all" && doc.audience !== "customer")) {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    const [currentEffective] = await tx
      .select({ id: policyVersions.id })
      .from(policyVersions)
      .where(
        and(
          eq(policyVersions.documentId, doc.id),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, now),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id))
      .for("share")
      .limit(1);

    if (!currentEffective) {
      throw conflict(
        "ONBOARDING_POLICY_UNAVAILABLE",
        "This policy is not currently available.",
      );
    }

    if (
      ver.effectiveAt.getTime() > now.getTime() ||
      currentEffective.id !== ver.id ||
      ver.contentHash !== input.contentHash
    ) {
      throw conflict(
        "POLICY_VERSION_CHANGED",
        "This policy was updated since this screen loaded. Please review the current version.",
      );
    }

    // Security Ruling 7: one `policy_declines` row per `(userId, policyVersionId, wizardVersion)`;
    // repeat declines are de-duplicated and do not emit a second `policy.declined` event.
    // Exclusive no-op upsert on `cmp_pol_dec_usr_ver_wiz_uq` avoids absent-key gap locks across
    // distinct customers and takes X directly on an existing duplicate row.
    const reqCtx = getRequestContext();
    const requestId = reqCtx?.requestId ?? ulid(now.getTime());
    const sourceAddressPseudonym = reqCtx?.ipAddress
      ? deps.crypto.pseudonym(reqCtx.ipAddress, "compliance.policy_decline.ip")
      : null;

    const declinePublicId = ulid(now.getTime());
    await tx
      .insert(policyDeclines)
      .values({
        publicId: declinePublicId,
        userId: input.userId,
        documentId: doc.id,
        policyVersionId: ver.id,
        wizardVersion,
        versionContentHash: ver.contentHash,
        context: "onboarding",
        sessionEnded: input.sessionEnded,
        requestId,
        sourceAddressPseudonym,
        declinedAt: now,
        createdAt: now,
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${policyDeclines.id}` } });

    const [persisted] = await tx
      .select()
      .from(policyDeclines)
      .where(
        and(
          eq(policyDeclines.userId, input.userId),
          eq(policyDeclines.policyVersionId, ver.id),
          eq(policyDeclines.wizardVersion, wizardVersion),
        ),
      )
      .for("update")
      .limit(1);

    if (!persisted) {
      throw conflict("DECLINE_WRITE_CONFLICT", "Could not record policy decline. Please try again.");
    }

    if (persisted.publicId !== declinePublicId) {
      return {
        declinePublicId: persisted.publicId,
        documentPublicId: doc.publicId,
        versionNumber: ver.versionNumber,
        duplicate: true,
      };
    }

    await deps.audit.record(
      {
        category: "security",
        eventName: "policy.declined",
        action: "refuse",
        outcome: "completed",
        actor: { userId: input.userId, role: input.actorRole },
        resource: { type: "policy_version", publicId: ver.publicId },
        attributes: {
          decline_public_id: declinePublicId,
          document_public_id: doc.publicId,
          version_public_id: ver.publicId,
          version_number: ver.versionNumber,
          wizard_version: wizardVersion,
          content_hash: ver.contentHash,
          context: "onboarding",
          session_ended: input.sessionEnded,
        },
      },
      tx,
    );

    return {
      declinePublicId,
      documentPublicId: doc.publicId,
      versionNumber: ver.versionNumber,
      duplicate: false,
    };
  }


  /* --------------------------------------------------------- admin authoring */

  async function adminListDocuments(principal: SessionPrincipal): Promise<PolicyDocumentAdminSummary[]> {
    await assertAdminPoliciesReadCapability(deps, principal, { type: "policy_document" });
    const docs = await deps.db.select().from(policyDocuments).orderBy(asc(policyDocuments.slug));
    if (docs.length === 0) return [];
    const gateSnapshot = await readOrderAgreementGateSnapshot(deps);

    const docIds = docs.map((d) => d.id);
    const versions = await deps.db
      .select()
      .from(policyVersions)
      .where(inArray(policyVersions.documentId, docIds))
      .orderBy(desc(policyVersions.versionNumber));

    const versionsByDoc = new Map<number, (typeof policyVersions.$inferSelect)[]>();
    for (const ver of versions) {
      const list = versionsByDoc.get(ver.documentId) ?? [];
      list.push(ver);
      versionsByDoc.set(ver.documentId, list);
    }

    return docs.map((doc) => {
      const docVersions = versionsByDoc.get(doc.id) ?? [];
      const currentPub =
        docVersions.find((v) => v.id === doc.currentPublishedVersionId) ??
        docVersions.find((v) => v.status === "published" && v.origin === "portal") ??
        null;
      return {
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        kind: doc.kind,
        audience: doc.audience,
        requiresAcceptance: doc.requiresAcceptance,
        requiresTypedSignature: doc.requiresTypedSignature,
        stampAcceptedCopy: doc.stampAcceptedCopy,
        stampedByAgreementGate: isAgreementGatePolicy(doc, gateSnapshot),
        active: doc.active,
        version: doc.version,
        currentPublishedVersion: currentPub
          ? {
              versionPublicId: currentPub.publicId,
              versionNumber: currentPub.versionNumber,
              versionLabel: currentPub.versionLabel,
              contentHash: currentPub.contentHash,
              effectiveAt: currentPub.effectiveAt,
              publishedAt: currentPub.publishedAt,
            }
          : null,
        draftCount: docVersions.filter((v) => v.status === "draft").length,
        publishedCount: docVersions.filter((v) => v.status === "published").length,
        updatedAt: doc.updatedAt,
      };
    });
  }

  async function adminGetDocument(
    principal: SessionPrincipal,
    documentPublicId: string,
  ): Promise<{
    document: Omit<PolicyDocumentAdminSummary, "draftCount" | "publishedCount" | "currentPublishedVersion">;
    versions: PolicyVersionAdminView[];
    usedByWorkflowPhases: PolicyWorkflowPhaseUsageView[];
    usedByWelcomeWizard: PolicyWelcomeWizardUsageView;
  }> {
    await assertAdminPoliciesReadCapability(deps, principal, { type: "policy_document", publicId: documentPublicId });
    const [doc] = await deps.db
      .select()
      .from(policyDocuments)
      .where(eq(policyDocuments.publicId, documentPublicId))
      .limit(1);
    if (!doc) throw notFound("POLICY_DOCUMENT_NOT_FOUND");
    const gateSnapshot = await readOrderAgreementGateSnapshot(deps);

    const ordersSvc = (deps.services as Partial<typeof deps.services>).orders as
      | {
          listWorkflowPhasePolicyUsages?: (
            policyPublicId: string,
            tx?: DbOrTx,
          ) => Promise<PolicyWorkflowPhaseUsageView[]>;
        }
      | undefined;

    const onboardingSvc = (deps.services as Partial<typeof deps.services>).onboarding as
      | {
          getPolicyWizardUsage?: (
            policyPublicId: string,
            tx?: DbOrTx,
          ) => Promise<PolicyWelcomeWizardUsageView>;
        }
      | undefined;

    const [versions, usedByWorkflowPhases, usedByWelcomeWizard] = await Promise.all([
      deps.db
        .select()
        .from(policyVersions)
        .where(eq(policyVersions.documentId, doc.id))
        .orderBy(desc(policyVersions.versionNumber)),
      ordersSvc?.listWorkflowPhasePolicyUsages
        ? ordersSvc.listWorkflowPhasePolicyUsages(doc.publicId, deps.db)
        : Promise.resolve([] as PolicyWorkflowPhaseUsageView[]),
      onboardingSvc?.getPolicyWizardUsage
        ? onboardingSvc.getPolicyWizardUsage(doc.publicId, deps.db)
        : Promise.resolve(EMPTY_WELCOME_WIZARD_USAGE),
    ]);

    return {
      document: {
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        kind: doc.kind,
        audience: doc.audience,
        requiresAcceptance: doc.requiresAcceptance,
        requiresTypedSignature: doc.requiresTypedSignature,
        stampAcceptedCopy: doc.stampAcceptedCopy,
        stampedByAgreementGate: isAgreementGatePolicy(doc, gateSnapshot),
        active: doc.active,
        version: doc.version,
        updatedAt: doc.updatedAt,
      },
      versions: versions.map((v) => ({
        versionPublicId: v.publicId,
        versionNumber: v.versionNumber,
        versionLabel: v.versionLabel,
        status: v.status,
        contentFormat: v.contentFormat,
        bodyText: v.bodyText,
        contentHash: v.contentHash,
        changeSummary: v.changeSummary,
        effectiveAt: v.effectiveAt,
        publishedAt: v.publishedAt,
        origin: v.origin,
        createdAt: v.createdAt,
      })),
      usedByWorkflowPhases,
      usedByWelcomeWizard,
    };
  }

  async function adminCreateDocument(
    principal: SessionPrincipal,
    input: {
      slug: string;
      title: string;
      audience: PolicyAudience;
      requiresAcceptance: boolean;
      requiresTypedSignature: boolean;
      stampAcceptedCopy?: boolean | undefined;
      versionLabel: string;
      contentFormat: PolicyContentFormat;
      bodyText: string;
      changeSummary?: string | undefined;
      effectiveAt?: Date | undefined;
    },
  ): Promise<{ documentPublicId: string; draftVersionPublicId: string; contentHash: string }> {
    const now = deps.clock.now();
    const normalizedBody = normalizePolicyBody(input.bodyText);
    const contentHash = hashPolicyContent(normalizedBody);
    const effectiveAt = input.effectiveAt ?? now;

    return runComplianceTx(deps, principal, { type: "policy_document" }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      const [existing] = await tx
        .select({ id: policyDocuments.id })
        .from(policyDocuments)
        .where(eq(policyDocuments.slug, input.slug))
        .for("update")
        .limit(1);
      if (existing) {
        throw conflict("POLICY_SLUG_IN_USE", "A policy document with that slug already exists.");
      }

      const documentPublicId = ulid(now.getTime());
      const [docIns] = await tx.insert(policyDocuments).values({
        publicId: documentPublicId,
        slug: input.slug,
        title: input.title,
        audience: input.audience,
        requiresAcceptance: input.requiresAcceptance,
        requiresTypedSignature: input.requiresTypedSignature,
        stampAcceptedCopy: input.stampAcceptedCopy ?? false,
        active: true,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });

      const draftVersionPublicId = ulid(now.getTime());
      await tx.insert(policyVersions).values({
        publicId: draftVersionPublicId,
        documentId: docIns.insertId,
        versionNumber: 1,
        versionLabel: input.versionLabel,
        status: "draft",
        contentFormat: input.contentFormat,
        bodyText: normalizedBody,
        contentHash,
        changeSummary: input.changeSummary ?? null,
        effectiveAt,
        origin: "portal",
        createdAt: now,
        updatedAt: now,
      });

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.document.created",
          action: "create",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_document", publicId: documentPublicId },
          attributes: {
            slug: input.slug,
            audience: input.audience,
            requires_acceptance: input.requiresAcceptance,
            stamp_accepted_copy: input.stampAcceptedCopy ?? false,
            draft_version_public_id: draftVersionPublicId,
          },
        },
        tx,
      );

      return { documentPublicId, draftVersionPublicId, contentHash };
    });
  }

  /**
   * Increment 12 (D3): Creates and immediately publishes v1 of a welcome-wizard custom acceptance policy
   * (`kind = "custom_acceptance"`, `requiresAcceptance = false`, `audience = "customer"`).
   */
  async function adminCreateCustomAcceptance(
    principal: SessionPrincipal,
    input: {
      title: string;
      slug?: string | undefined;
      versionLabel?: string | undefined;
      contentFormat?: PolicyContentFormat | undefined;
      bodyText: string;
      requiresTypedSignature?: boolean | undefined;
      changeSummary?: string | undefined;
    },
  ): Promise<CreateCustomAcceptanceResult> {
    const now = deps.clock.now();
    const normalizedBody = normalizePolicyBody(input.bodyText);
    const contentHash = hashPolicyContent(normalizedBody);
    const versionLabel = input.versionLabel?.trim() || "1.0";
    const contentFormat: PolicyContentFormat = input.contentFormat ?? "safe_markdown";
    const requiresTypedSignature = input.requiresTypedSignature ?? false;

    return runComplianceTx(deps, principal, { type: "policy_document" }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      let resolvedSlug: string;
      if (input.slug) {
        const [existing] = await tx
          .select({ id: policyDocuments.id })
          .from(policyDocuments)
          .where(eq(policyDocuments.slug, input.slug))
          .for("update")
          .limit(1);
        if (existing) {
          throw conflict("POLICY_SLUG_IN_USE", "A policy document with that slug already exists.");
        }
        resolvedSlug = input.slug;
      } else {
        const base = deriveCustomAcceptanceBaseSlug(input.title);
        const [existingBase] = await tx
          .select({ id: policyDocuments.id })
          .from(policyDocuments)
          .where(eq(policyDocuments.slug, base))
          .for("update")
          .limit(1);
        if (!existingBase) {
          resolvedSlug = base;
        } else {
          const suffixed = `${base}-${ulid(now.getTime()).slice(-6).toLowerCase()}`;
          const [existingSuffixed] = await tx
            .select({ id: policyDocuments.id })
            .from(policyDocuments)
            .where(eq(policyDocuments.slug, suffixed))
            .for("update")
            .limit(1);
          if (existingSuffixed) {
            throw conflict("POLICY_SLUG_IN_USE", "A policy document with that slug already exists.");
          }
          resolvedSlug = suffixed;
        }
      }

      const documentPublicId = ulid(now.getTime());
      const [docIns] = await tx.insert(policyDocuments).values({
        publicId: documentPublicId,
        slug: resolvedSlug,
        title: input.title,
        kind: "custom_acceptance",
        audience: "customer",
        requiresAcceptance: false,
        requiresTypedSignature,
        active: true,
        version: 1,
        createdAt: now,
        updatedAt: now,
      });

      const versionPublicId = ulid(now.getTime());
      const [verIns] = await tx.insert(policyVersions).values({
        publicId: versionPublicId,
        documentId: docIns.insertId,
        versionNumber: 1,
        versionLabel,
        status: "published",
        contentFormat,
        bodyText: normalizedBody,
        contentHash,
        changeSummary: input.changeSummary ?? null,
        effectiveAt: now,
        publishedAt: now,
        publishedByUserId: liveActor.userId,
        origin: "portal",
        createdAt: now,
        updatedAt: now,
      });

      await tx
        .update(policyDocuments)
        .set({
          currentPublishedVersionId: verIns.insertId,
          updatedAt: now,
        })
        .where(eq(policyDocuments.id, docIns.insertId));

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.document.created",
          action: "create",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_document", publicId: documentPublicId },
          attributes: {
            slug: resolvedSlug,
            kind: "custom_acceptance",
            audience: "customer",
            requires_acceptance: false,
            requires_typed_signature: requiresTypedSignature,
          },
        },
        tx,
      );

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.version.published",
          action: "transition",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_version", publicId: versionPublicId },
          attributes: {
            document_public_id: documentPublicId,
            slug: resolvedSlug,
            kind: "custom_acceptance",
            version_number: 1,
            content_hash: contentHash,
            requires_acceptance: false,
          },
        },
        tx,
      );

      return {
        documentPublicId,
        slug: resolvedSlug,
        title: input.title,
        kind: "custom_acceptance",
        requiresTypedSignature,
        versionPublicId,
        versionNumber: 1,
        versionLabel,
        contentFormat,
        contentHash,
        effectiveAt: now,
        publishedAt: now,
      };
    });
  }

  async function adminUpdateDocument(
    principal: SessionPrincipal,
    input: {
      documentPublicId: string;
      expectedVersion: number;
      title: string;
      audience: PolicyAudience;
      requiresAcceptance: boolean;
      requiresTypedSignature: boolean;
      /** R25: omitted keeps the stored value. */
      stampAcceptedCopy?: boolean | undefined;
      active: boolean;
    },
  ): Promise<{ documentPublicId: string; version: number }> {
    const now = deps.clock.now();

    return runComplianceTx(deps, principal, { type: "policy_document", publicId: input.documentPublicId }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      // Contract D2 / Security Ruling 3 lock order: acquire `onboarding_wizard` head FOR SHARE
      // BEFORE locking `policy_documents` FOR UPDATE whenever an edit could retire or re-scope a policy.
      const onboardingSvc = (deps.services as Partial<typeof deps.services>).onboarding as
        | {
            lockHeadForShare?: (tx: Tx) => Promise<void>;
            getPolicyWizardUsage?: (
              policyPublicId: string,
              tx?: DbOrTx,
            ) => Promise<PolicyWelcomeWizardUsageView>;
          }
        | undefined;
      if (!input.active || input.audience === "staff") {
        if (onboardingSvc?.lockHeadForShare) {
          await onboardingSvc.lockHeadForShare(tx);
        }
      }

      const [doc] = await tx
        .select()
        .from(policyDocuments)
        .where(eq(policyDocuments.publicId, input.documentPublicId))
        .for("update")
        .limit(1);
      if (!doc) throw notFound("POLICY_DOCUMENT_NOT_FOUND");
      if (doc.version !== input.expectedVersion) {
        throw conflict("VERSION_MISMATCH", "This policy document was updated by another administrator. Reload and try again.");
      }

      // Security Ruling 6: `kind = custom_acceptance => requires_acceptance = false AND audience = customer`.
      if (
        doc.kind === "custom_acceptance" &&
        (input.requiresAcceptance || input.audience !== "customer")
      ) {
        throw conflict(
          "CUSTOM_ACCEPTANCE_INVARIANT",
          "Custom acceptance policies apply only to customers inside the welcome wizard and cannot require global acceptance.",
        );
      }

      // Contract D5: refuse retiring (`active = false`) or switching to staff-only while used by the enabled welcome wizard.
      if ((!input.active || input.audience === "staff") && onboardingSvc?.getPolicyWizardUsage) {
        const usage = await onboardingSvc.getPolicyWizardUsage(doc.publicId, tx);
        if (usage.usedByEnabledPublished) {
          throw conflict(
            "POLICY_IN_USE_BY_WELCOME_WIZARD",
            "This policy is used by the enabled welcome wizard. Remove it from the published welcome wizard or disable the welcome wizard before retiring it or restricting it to staff.",
          );
        }
      }

      const nextVersion = doc.version + 1;
      await tx
        .update(policyDocuments)
        .set({
          title: input.title,
          audience: input.audience,
          requiresAcceptance: input.requiresAcceptance,
          requiresTypedSignature: input.requiresTypedSignature,
          ...(input.stampAcceptedCopy === undefined ? {} : { stampAcceptedCopy: input.stampAcceptedCopy }),
          active: input.active,
          version: nextVersion,
          updatedAt: now,
        })
        .where(eq(policyDocuments.id, doc.id));

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.document.updated",
          action: "update",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_document", publicId: doc.publicId },
          attributes: {
            audience: input.audience,
            requires_acceptance: input.requiresAcceptance,
            requires_typed_signature: input.requiresTypedSignature,
            ...(input.stampAcceptedCopy === undefined ? {} : { stamp_accepted_copy: input.stampAcceptedCopy }),
            active: input.active,
          },
        },
        tx,
      );

      return { documentPublicId: doc.publicId, version: nextVersion };
    });
  }

  async function adminCreateDraftVersion(
    principal: SessionPrincipal,
    input: {
      documentPublicId: string;
      versionLabel: string;
      contentFormat: PolicyContentFormat;
      bodyText: string;
      changeSummary?: string | undefined;
      effectiveAt?: Date | undefined;
    },
  ): Promise<{ versionPublicId: string; versionNumber: number; contentHash: string }> {
    const now = deps.clock.now();
    const normalizedBody = normalizePolicyBody(input.bodyText);
    const contentHash = hashPolicyContent(normalizedBody);

    return runComplianceTx(deps, principal, { type: "policy_document", publicId: input.documentPublicId }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      const [doc] = await tx
        .select()
        .from(policyDocuments)
        .where(eq(policyDocuments.publicId, input.documentPublicId))
        .for("update")
        .limit(1);
      if (!doc) throw notFound("POLICY_DOCUMENT_NOT_FOUND");

      const existingVersions = await tx
        .select({ versionNumber: policyVersions.versionNumber, versionLabel: policyVersions.versionLabel })
        .from(policyVersions)
        .where(eq(policyVersions.documentId, doc.id))
        .orderBy(desc(policyVersions.versionNumber));

      if (existingVersions.some((v) => v.versionLabel === input.versionLabel)) {
        throw conflict("POLICY_VERSION_LABEL_IN_USE", "That version label is already used on this policy document.");
      }

      const nextNum = (existingVersions[0]?.versionNumber ?? 0) + 1;
      const versionPublicId = ulid(now.getTime());

      await tx.insert(policyVersions).values({
        publicId: versionPublicId,
        documentId: doc.id,
        versionNumber: nextNum,
        versionLabel: input.versionLabel,
        status: "draft",
        contentFormat: input.contentFormat,
        bodyText: normalizedBody,
        contentHash,
        changeSummary: input.changeSummary ?? null,
        effectiveAt: input.effectiveAt ?? now,
        origin: "portal",
        createdAt: now,
        updatedAt: now,
      });

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.version.draft_saved",
          action: "create",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_version", publicId: versionPublicId },
          attributes: {
            document_public_id: doc.publicId,
            version_number: nextNum,
            content_hash: contentHash,
          },
        },
        tx,
      );

      return { versionPublicId, versionNumber: nextNum, contentHash };
    });
  }

  async function adminUpdateDraftVersion(
    principal: SessionPrincipal,
    input: {
      versionPublicId: string;
      versionLabel: string;
      contentFormat: PolicyContentFormat;
      bodyText: string;
      changeSummary?: string | undefined;
      effectiveAt: Date;
    },
  ): Promise<{ versionPublicId: string; contentHash: string }> {
    const now = deps.clock.now();
    const normalizedBody = normalizePolicyBody(input.bodyText);
    const contentHash = hashPolicyContent(normalizedBody);

    return runComplianceTx(deps, principal, { type: "policy_version", publicId: input.versionPublicId }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      const [ver] = await tx
        .select()
        .from(policyVersions)
        .where(eq(policyVersions.publicId, input.versionPublicId))
        .for("update")
        .limit(1);
      if (!ver) throw notFound("POLICY_VERSION_NOT_FOUND");
      if (ver.status !== "draft") {
        throw conflict("POLICY_VERSION_IMMUTABLE", "Published policy versions cannot be modified.");
      }

      const siblings = await tx
        .select({ id: policyVersions.id, versionLabel: policyVersions.versionLabel })
        .from(policyVersions)
        .where(eq(policyVersions.documentId, ver.documentId));
      if (siblings.some((s) => s.id !== ver.id && s.versionLabel === input.versionLabel)) {
        throw conflict("POLICY_VERSION_LABEL_IN_USE", "That version label is already used on this policy document.");
      }

      await tx
        .update(policyVersions)
        .set({
          versionLabel: input.versionLabel,
          contentFormat: input.contentFormat,
          bodyText: normalizedBody,
          contentHash,
          changeSummary: input.changeSummary ?? null,
          effectiveAt: input.effectiveAt,
          updatedAt: now,
        })
        .where(eq(policyVersions.id, ver.id));

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.version.draft_saved",
          action: "update",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_version", publicId: ver.publicId },
          attributes: {
            version_number: ver.versionNumber,
            content_hash: contentHash,
          },
        },
        tx,
      );

      return { versionPublicId: ver.publicId, contentHash };
    });
  }

  async function adminDeleteDraftVersion(
    principal: SessionPrincipal,
    versionPublicId: string,
  ): Promise<{ deleted: true }> {
    return runComplianceTx(deps, principal, { type: "policy_version", publicId: versionPublicId }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      // Re-check status under row lock and record durable audit BEFORE deletion.
      const [ver] = await tx
        .select()
        .from(policyVersions)
        .where(eq(policyVersions.publicId, versionPublicId))
        .for("update")
        .limit(1);
      if (!ver) throw notFound("POLICY_VERSION_NOT_FOUND");
      if (ver.status !== "draft") {
        throw conflict("POLICY_VERSION_IMMUTABLE", "Published policy versions cannot be deleted.");
      }

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.version.draft_deleted",
          action: "delete",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_version", publicId: ver.publicId },
          attributes: { version_number: ver.versionNumber },
        },
        tx,
      );

      await tx.delete(policyVersions).where(eq(policyVersions.id, ver.id));

      return { deleted: true };
    });
  }

  async function adminPublishVersion(
    principal: SessionPrincipal,
    input: { versionPublicId: string; effectiveAt?: Date | undefined },
  ): Promise<{ versionPublicId: string; contentHash: string; publishedAt: Date; effectiveAt: Date }> {
    const now = deps.clock.now();

    return runComplianceTx(deps, principal, { type: "policy_version", publicId: input.versionPublicId }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");

      const [ver] = await tx
        .select()
        .from(policyVersions)
        .where(eq(policyVersions.publicId, input.versionPublicId))
        .for("update")
        .limit(1);
      if (!ver) throw notFound("POLICY_VERSION_NOT_FOUND");
      if (ver.status === "published") {
        throw conflict("POLICY_VERSION_IMMUTABLE", "This policy version is already published.");
      }

      const [doc] = await tx
        .select()
        .from(policyDocuments)
        .where(eq(policyDocuments.id, ver.documentId))
        .for("update")
        .limit(1);
      if (!doc) throw notFound("POLICY_DOCUMENT_NOT_FOUND");

      const normalizedBody = normalizePolicyBody(ver.bodyText);
      const lockedHash = hashPolicyContent(normalizedBody);
      const effectiveAt = input.effectiveAt ?? ver.effectiveAt;

      await tx
        .update(policyVersions)
        .set({
          status: "published",
          bodyText: normalizedBody,
          contentHash: lockedHash,
          effectiveAt,
          publishedAt: now,
          publishedByUserId: liveActor.userId,
          updatedAt: now,
        })
        .where(eq(policyVersions.id, ver.id));

      await tx
        .update(policyDocuments)
        .set({
          currentPublishedVersionId: ver.id,
          version: doc.version + 1,
          updatedAt: now,
        })
        .where(eq(policyDocuments.id, doc.id));

      if (doc.kind === "standard" && hooks?.onVersionPublished) {
        await hooks.onVersionPublished(tx, {
          documentId: doc.id,
          versionId: ver.id,
          publishedAt: now,
          requiresAcceptance: doc.requiresAcceptance,
          active: doc.active,
          kind: doc.kind,
          actor: liveActor,
        });
      }

      await deps.audit.record(
        {
          category: "admin",
          eventName: "policy.version.published",
          action: "transition",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "policy_version", publicId: ver.publicId },
          attributes: {
            document_public_id: doc.publicId,
            slug: doc.slug,
            version_number: ver.versionNumber,
            content_hash: lockedHash,
            requires_acceptance: doc.requiresAcceptance,
          },
        },
        tx,
      );

      return { versionPublicId: ver.publicId, contentHash: lockedHash, publishedAt: now, effectiveAt };
    });
  }

  async function adminListAcceptances(
    principal: SessionPrincipal,
    input: {
      documentPublicId?: string | undefined;
      versionPublicId?: string | undefined;
      userPublicId?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ): Promise<{
    items: Array<
      PolicyAcceptanceEvidenceView & {
        userPublicId: string;
        sourceAddressPseudonym: string | null;
      }
    >;
    nextCursor: string | null;
  }> {
    await assertAdminPoliciesReadCapability(deps, principal, { type: "policy_acceptance" });
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const afterId = decodeIdCursor(input.cursor);

    const conditions = [];
    if (afterId !== null) {
      conditions.push(lt(policyAcceptances.id, afterId));
    }
    if (input.documentPublicId) {
      const [doc] = await deps.db
        .select({ id: policyDocuments.id })
        .from(policyDocuments)
        .where(eq(policyDocuments.publicId, input.documentPublicId))
        .limit(1);
      if (!doc) return { items: [], nextCursor: null };
      conditions.push(eq(policyAcceptances.documentId, doc.id));
    }
    if (input.versionPublicId) {
      const [ver] = await deps.db
        .select({ id: policyVersions.id })
        .from(policyVersions)
        .where(eq(policyVersions.publicId, input.versionPublicId))
        .limit(1);
      if (!ver) return { items: [], nextCursor: null };
      conditions.push(eq(policyAcceptances.policyVersionId, ver.id));
    }
    if (input.userPublicId) {
      const [usr] = await deps.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.publicId, input.userPublicId))
        .limit(1);
      if (!usr) return { items: [], nextCursor: null };
      conditions.push(eq(policyAcceptances.userId, usr.id));
    }

    const rows = await deps.db
      .select({
        acceptance: policyAcceptances,
        doc: policyDocuments,
        ver: policyVersions,
        userPublicId: users.publicId,
      })
      .from(policyAcceptances)
      .innerJoin(policyDocuments, eq(policyAcceptances.documentId, policyDocuments.id))
      .innerJoin(policyVersions, eq(policyAcceptances.policyVersionId, policyVersions.id))
      .innerJoin(users, eq(policyAcceptances.userId, users.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(desc(policyAcceptances.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice[slice.length - 1];

    return {
      items: slice.map(({ acceptance, doc, ver, userPublicId }) => ({
        acceptancePublicId: acceptance.publicId,
        userPublicId,
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        versionPublicId: ver.publicId,
        versionNumber: ver.versionNumber,
        versionLabel: ver.versionLabel,
        versionContentHash: acceptance.versionContentHash,
        acceptedAt: acceptance.acceptedAt,
        requestId: acceptance.requestId,
        sourceAddressPseudonym: acceptance.sourceAddressPseudonym,
        method: acceptance.method,
        hasTypedSignature: acceptance.signerNameEnc !== null,
        signerNameMatch: acceptance.signerNameMatch ?? null,
        orderPublicId: acceptance.orderPublicId,
        origin: acceptance.origin,
      })),
      nextCursor: hasMore && last ? encodeIdCursor(last.acceptance.id) : null,
    };
  }

  async function versionForGate(
    policyPublicId: string,
    tx?: DbOrTx,
  ): Promise<PolicyForGateView | null> {
    const dbOrTx = tx ?? deps.db;
    const [doc] = await dbOrTx
      .select()
      .from(policyDocuments)
      .where(and(eq(policyDocuments.publicId, policyPublicId), eq(policyDocuments.kind, "standard")))
      .limit(1);
    if (!doc) return null;
    if (!doc.active) {
      return {
        documentId: doc.id,
        documentPublicId: doc.publicId,
        slug: doc.slug,
        title: doc.title,
        audience: doc.audience,
        active: false,
        currentVersion: null,
      };
    }
    const [ver] = await dbOrTx
      .select()
      .from(policyVersions)
      .where(
        and(
          eq(policyVersions.documentId, doc.id),
          eq(policyVersions.status, "published"),
          eq(policyVersions.origin, "portal"),
          lte(policyVersions.effectiveAt, deps.clock.now()),
        ),
      )
      .orderBy(desc(policyVersions.versionNumber), desc(policyVersions.id))
      .limit(1);
    return {
      documentId: doc.id,
      documentPublicId: doc.publicId,
      slug: doc.slug,
      title: doc.title,
      audience: doc.audience,
      active: doc.active,
      currentVersion: ver
        ? {
            id: ver.id,
            publicId: ver.publicId,
            versionNumber: ver.versionNumber,
            versionLabel: ver.versionLabel,
            contentFormat: ver.contentFormat,
            bodyText: ver.bodyText,
            contentHash: ver.contentHash,
            effectiveAt: ver.effectiveAt,
            publishedAt: ver.publishedAt,
          }
        : null,
    };
  }

  async function versionById(
    versionId: number,
    tx?: DbOrTx,
  ): Promise<PolicyForGateView | null> {
    const dbOrTx = tx ?? deps.db;
    const [ver] = await dbOrTx
      .select()
      .from(policyVersions)
      .where(eq(policyVersions.id, versionId))
      .limit(1);
    if (!ver) return null;
    const [doc] = await dbOrTx
      .select()
      .from(policyDocuments)
      .where(and(eq(policyDocuments.id, ver.documentId), eq(policyDocuments.kind, "standard")))
      .limit(1);
    if (!doc) return null;
    return {
      documentId: doc.id,
      documentPublicId: doc.publicId,
      slug: doc.slug,
      title: doc.title,
      audience: doc.audience,
      active: doc.active,
      currentVersion: {
        id: ver.id,
        publicId: ver.publicId,
        versionNumber: ver.versionNumber,
        versionLabel: ver.versionLabel,
        contentFormat: ver.contentFormat,
        bodyText: ver.bodyText,
        contentHash: ver.contentHash,
        effectiveAt: ver.effectiveAt,
        publishedAt: ver.publishedAt,
      },
    };
  }

  async function healthCounts(): Promise<{ publishedDocuments: number; requiredDocuments: number }> {
    const [pubRow] = await deps.db
      .select({ total: count() })
      .from(policyDocuments)
      .where(and(eq(policyDocuments.active, true)));
    const activePairs = await loadActiveEffectivePublishedPolicies(deps.db, deps.clock.now());
    return {
      publishedDocuments: activePairs.length,
      requiredDocuments: activePairs.filter(({ doc }) => doc.requiresAcceptance && pubRow !== undefined).length,
    };
  }

  const acceptanceLog = createAcceptanceLogService(deps);

  async function readSignatureNameCheck(tx?: Tx): Promise<SignatureNameCheckSetting> {
    const mode = await deps.settings.get(
      SIGNATURE_NAME_CHECK.key,
      parseSignatureNameCheckSetting,
      SIGNATURE_NAME_CHECK.default,
      tx,
    );
    return parseSignatureNameCheckSetting(mode);
  }

  async function adminGetSignatureNameCheck(
    principal: SessionPrincipal,
  ): Promise<SignatureNameCheckSetting> {
    await assertLiveActorInTx(deps, principal, deps.db as unknown as Tx, "policies.manage");
    return readSignatureNameCheck();
  }

  async function adminUpdateSignatureNameCheck(
    principal: SessionPrincipal,
    input: SignatureNameCheckSetting,
  ): Promise<SignatureNameCheckSetting> {
    const cleaned = parseSignatureNameCheckSetting(input);
    return runComplianceTx(deps, principal, { type: "compliance_setting", publicId: SIGNATURE_NAME_CHECK.key }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");
      const prev = await readSignatureNameCheck(tx);
      await writeSetting(deps.settings, SIGNATURE_NAME_CHECK, cleaned, tx);
      await deps.audit.record(
        {
          category: "admin",
          eventName: "compliance.signature_name_check.updated",
          action: "update",
          outcome: "completed",
          actor: { userId: liveActor.userId, role: liveActor.role },
          resource: { type: "compliance_setting", publicId: SIGNATURE_NAME_CHECK.key },
          attributes: {
            previous_mode: prev.mode,
            next_mode: cleaned.mode,
          },
        },
        tx,
      );
      return cleaned;
    });
  }

  const acceptedCopyReader = createAcceptedCopyReader(deps);

  /** Increment 21 (R28): the signed-in user's own stamped copy; anything else is NOT_FOUND. */
  async function myAcceptedCopy(principal: SessionPrincipal, input: { acceptancePublicId: string }): Promise<AcceptedCopyView> {
    return acceptedCopyReader.forOwner(principal, input);
  }

  return {
    listPublished,
    requiredAcceptancesFor,
    myAcceptedCopy,
    assertRequiredPoliciesAccepted,
    myStatus,
    accept,
    acceptRemediation,
    recordRegistrationAcceptances,
    recordCheckoutAcceptances,
    listOnboardingPolicyChoices,
    evaluateUserPolicySet,
    acceptOnboardingInTx,
    recordOnboardingSignatureMismatch,
    recordOnboardingDeclineInTx,
    versionForGate,
    versionById,
    admin: {
      listDocuments: adminListDocuments,
      getDocument: adminGetDocument,
      createDocument: adminCreateDocument,
      createCustomAcceptance: adminCreateCustomAcceptance,
      updateDocument: adminUpdateDocument,
      createDraftVersion: adminCreateDraftVersion,
      updateDraftVersion: adminUpdateDraftVersion,
      deleteDraftVersion: adminDeleteDraftVersion,
      publishVersion: adminPublishVersion,
      listAcceptances: adminListAcceptances,
      acceptanceLog,
      getSignatureNameCheck: adminGetSignatureNameCheck,
      updateSignatureNameCheck: adminUpdateSignatureNameCheck,
    },
    healthCounts,
  };
}

export type PoliciesService = ReturnType<typeof createPoliciesService>;
