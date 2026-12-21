/**
 * Increment 21 (R24): "Add policies from files" — preview, then an all-or-nothing commit.
 *
 * - Requires `policies.manage` (a step-up capability, the same gate as creating one document today),
 *   re-checked live inside the transaction.
 * - The commit recomputes every title, slug and hash from the submitted text. From the preview it
 *   trusts only the admin's per-file choices, keyed by file index plus content SHA-256; a mismatch is
 *   `CONFLICT` (`BULK_PREVIEW_STALE`) and asks for a new preview.
 * - Every new document gets a DRAFT v1 (audience customer, acceptance not required). Nothing is published.
 * - A file whose slug already belongs to a document is skipped by default; "Add as a new draft version"
 *   (`new_version`) adds a draft to that document instead, so a re-run of the same batch is idempotent.
 */
import { desc, eq, inArray, like, or } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { conflict, validation } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import { assertLiveActorInTx, runComplianceTx } from "./actorAuth.js";
import {
  analyzeBulkFile,
  bulkPolicyCreateSchema,
  bulkPolicyPreviewSchema,
  slugWithSuffix,
  type AnalyzedBulkFile,
  type BulkFileIssue,
  type BulkPolicyAction,
  type BulkPolicyCreateInput,
  type BulkPolicyPreviewInput,
} from "./bulkPoliciesSchema.js";
import { policyDocuments, policyVersions } from "./schema.js";

const NEW_DOCUMENT_VERSION_LABEL = "1.0";
const MAX_SUFFIX = 999;

export interface BulkPolicyPreviewItem {
  index: number;
  fileName: string;
  sha256: string;
  title: string;
  /** The slug a new document would get (unique within the batch and against existing documents). */
  slug: string;
  status: "new" | "slug_exists" | "invalid";
  issues: BulkFileIssue[];
  /** Present when `status = "slug_exists"`. */
  existingDocument?: { documentPublicId: string; title: string; canAddVersion: boolean };
  defaultAction: BulkPolicyAction;
  allowedActions: BulkPolicyAction[];
}

export interface BulkPolicyCreateResult {
  documents: Array<{ index: number; documentPublicId: string; draftVersionPublicId: string; slug: string }>;
  versions: Array<{ index: number; documentPublicId: string; versionPublicId: string; versionNumber: number }>;
  skipped: number[];
}

interface ExistingDoc {
  id: number;
  publicId: string;
  slug: string;
  title: string;
  kind: string;
}

async function loadExistingSlugs(tx: Tx, bases: readonly string[], lock: boolean): Promise<Map<string, ExistingDoc>> {
  const unique = [...new Set(bases)];
  if (unique.length === 0) return new Map();
  // Slugs are `[a-z0-9-]` only, so they carry no LIKE wildcards.
  const where = or(inArray(policyDocuments.slug, unique), ...unique.map((b) => like(policyDocuments.slug, `${b.slice(0, 60)}%`)));
  const q = tx
    .select({ id: policyDocuments.id, publicId: policyDocuments.publicId, slug: policyDocuments.slug, title: policyDocuments.title, kind: policyDocuments.kind })
    .from(policyDocuments)
    .where(where);
  const rows = lock ? await q.for("update") : await q;
  return new Map(rows.map((r) => [r.slug, r]));
}

interface Plan {
  file: AnalyzedBulkFile;
  slug: string;
  existing: ExistingDoc | undefined;
}

/** Deterministic in index order, so the preview and the commit agree for the same input and database. */
function planBatch(files: AnalyzedBulkFile[], existing: Map<string, ExistingDoc>): Plan[] {
  const taken = new Set(existing.keys());
  return files.map((file) => {
    const match = existing.get(file.baseSlug);
    let slug = file.baseSlug;
    for (let n = 1; n <= MAX_SUFFIX; n += 1) {
      const candidate = slugWithSuffix(file.baseSlug, n);
      if (!taken.has(candidate)) {
        slug = candidate;
        break;
      }
    }
    taken.add(slug);
    return { file, slug, existing: match };
  });
}

function toPreviewItem(plan: Plan): BulkPolicyPreviewItem {
  const { file, existing } = plan;
  const invalid = file.issues.length > 0;
  const canAddVersion = existing?.kind === "standard";
  const allowedActions: BulkPolicyAction[] = invalid
    ? ["skip"]
    : existing
      ? canAddVersion ? ["skip", "new_version", "create"] : ["skip", "create"]
      : ["create", "skip"];
  return {
    index: file.index,
    fileName: file.fileName,
    sha256: file.sha256,
    title: file.title,
    slug: plan.slug,
    status: invalid ? "invalid" : existing ? "slug_exists" : "new",
    issues: file.issues,
    ...(existing && !invalid
      ? { existingDocument: { documentPublicId: existing.publicId, title: existing.title, canAddVersion } }
      : {}),
    defaultAction: invalid || existing ? "skip" : "create",
    allowedActions,
  };
}

export function createBulkPoliciesService(deps: ModuleDeps) {
  async function bulkPreview(principal: SessionPrincipal, rawInput: BulkPolicyPreviewInput): Promise<{ items: BulkPolicyPreviewItem[] }> {
    const input = bulkPolicyPreviewSchema.parse(rawInput);
    const analyzed = input.files.map((f, i) => analyzeBulkFile(i, f));
    return runComplianceTx(deps, principal, { type: "policy" }, async (tx) => {
      await assertLiveActorInTx(deps, principal, tx, "policies.manage");
      const existing = await loadExistingSlugs(tx, analyzed.map((a) => a.baseSlug), false);
      return { items: planBatch(analyzed, existing).map(toPreviewItem) };
    });
  }

  async function bulkCreate(principal: SessionPrincipal, rawInput: BulkPolicyCreateInput): Promise<BulkPolicyCreateResult> {
    const input = bulkPolicyCreateSchema.parse(rawInput);
    const analyzed = input.files.map((f, i) => analyzeBulkFile(i, f));

    const choices = new Map<number, { sha256: string; action: BulkPolicyAction }>();
    for (const c of input.choices) {
      if (choices.has(c.index)) throw validation("BULK_CHOICE_DUPLICATE", "Each file can have only one choice.");
      if (c.index >= analyzed.length) throw conflict("BULK_PREVIEW_STALE", "The files changed since the preview. Please preview them again.");
      choices.set(c.index, { sha256: c.sha256, action: c.action });
    }
    for (const [index, c] of choices) {
      if (analyzed[index]!.sha256 !== c.sha256) {
        throw conflict("BULK_PREVIEW_STALE", "The files changed since the preview. Please preview them again.");
      }
    }

    const now = deps.clock.now();
    return runComplianceTx(deps, principal, { type: "policy" }, async (tx) => {
      const liveActor = await assertLiveActorInTx(deps, principal, tx, "policies.manage");
      const existing = await loadExistingSlugs(tx, analyzed.map((a) => a.baseSlug), true);
      const plans = planBatch(analyzed, existing);

      const result: BulkPolicyCreateResult = { documents: [], versions: [], skipped: [] };
      const work: Array<{ plan: Plan; action: "create" | "new_version" }> = [];
      for (const plan of plans) {
        const item = toPreviewItem(plan);
        const chosen = choices.get(plan.file.index)?.action;
        // All-or-nothing: an invalid file must be skipped explicitly by the admin.
        const action = chosen ?? (item.status === "invalid" ? "create" : item.defaultAction);
        if (!item.allowedActions.includes(action)) {
          if (item.status === "invalid") {
            throw validation("BULK_FILE_INVALID", "One or more files cannot be added. Skip them or fix them and preview again.", {
              index: plan.file.index,
            });
          }
          // e.g. new_version for a slug that no longer exists: the database changed since the preview.
          throw conflict("BULK_PREVIEW_STALE", "The policy list changed since the preview. Please preview the files again.");
        }
        if (action === "skip") result.skipped.push(plan.file.index);
        else work.push({ plan, action });
      }

      for (const { plan, action } of work) {
        const body = plan.file.normalizedBody!;
        const contentHash = plan.file.sha256;
        if (action === "create") {
          const documentPublicId = ulid(now.getTime());
          let insertId: number;
          try {
            const [docIns] = await tx.insert(policyDocuments).values({
              publicId: documentPublicId,
              slug: plan.slug,
              title: plan.file.title,
              audience: "customer",
              requiresAcceptance: false,
              requiresTypedSignature: false,
              active: true,
              version: 1,
              createdAt: now,
              updatedAt: now,
            });
            insertId = docIns.insertId;
          } catch (err) {
            if (isDuplicateKey(err)) {
              throw conflict("BULK_PREVIEW_STALE", "The policy list changed since the preview. Please preview the files again.");
            }
            throw err;
          }
          const draftVersionPublicId = ulid(now.getTime());
          await tx.insert(policyVersions).values({
            publicId: draftVersionPublicId,
            documentId: insertId,
            versionNumber: 1,
            versionLabel: NEW_DOCUMENT_VERSION_LABEL,
            status: "draft",
            contentFormat: plan.file.contentFormat,
            bodyText: body,
            contentHash,
            changeSummary: null,
            effectiveAt: now,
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
                slug: plan.slug,
                audience: "customer",
                requires_acceptance: false,
                draft_version_public_id: draftVersionPublicId,
              },
            },
            tx,
          );
          result.documents.push({ index: plan.file.index, documentPublicId, draftVersionPublicId, slug: plan.slug });
        } else {
          const doc = plan.existing!;
          const existingVersions = await tx
            .select({ versionNumber: policyVersions.versionNumber, versionLabel: policyVersions.versionLabel })
            .from(policyVersions)
            .where(eq(policyVersions.documentId, doc.id))
            .orderBy(desc(policyVersions.versionNumber))
            .for("update");
          const nextNum = (existingVersions[0]?.versionNumber ?? 0) + 1;
          const labels = new Set(existingVersions.map((v) => v.versionLabel));
          let versionLabel = `${nextNum}.0`;
          for (let k = 2; labels.has(versionLabel); k += 1) versionLabel = `${nextNum}.0-${k}`;
          const versionPublicId = ulid(now.getTime());
          await tx.insert(policyVersions).values({
            publicId: versionPublicId,
            documentId: doc.id,
            versionNumber: nextNum,
            versionLabel,
            status: "draft",
            contentFormat: plan.file.contentFormat,
            bodyText: body,
            contentHash,
            changeSummary: null,
            effectiveAt: now,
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
              attributes: { document_public_id: doc.publicId, version_number: nextNum, content_hash: contentHash },
            },
            tx,
          );
          result.versions.push({ index: plan.file.index, documentPublicId: doc.publicId, versionPublicId, versionNumber: nextNum });
        }
      }

      if (result.documents.length > 0) {
        await deps.audit.record(
          {
            category: "admin",
            eventName: "policy.bulk_created",
            action: "create",
            outcome: "completed",
            actor: { userId: liveActor.userId, role: liveActor.role },
            resource: { type: "policy" },
            safeCounts: { documents: result.documents.length },
          },
          tx,
        );
      }
      return result;
    });
  }

  return { bulkPreview, bulkCreate };
}

function isDuplicateKey(err: unknown): boolean {
  for (let e: unknown = err, i = 0; e && i < 4; e = (e as { cause?: unknown }).cause, i += 1) {
    if ((e as { code?: unknown }).code === "ER_DUP_ENTRY" || (e as { errno?: unknown }).errno === 1062) return true;
  }
  return false;
}

export type BulkPoliciesService = ReturnType<typeof createBulkPoliciesService>;
