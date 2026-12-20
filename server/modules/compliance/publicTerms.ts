/**
 * Increment 21 (R31): the public, unauthenticated Terms of Use read for `/terms`.
 *
 * Returns ONLY the document with slug `terms-of-use`, and only when it is active, `kind = "standard"`,
 * audience `all` or `customer`, and has a published portal version effective now (`effectiveAt <= now`,
 * the same rule as `loadActiveEffectivePublishedPolicies`). A future-dated publish never shows early.
 * Returns `null` otherwise; it never returns any other document. The client renders `bodyText` with
 * `SafePolicyText`.
 */
import { and, desc, eq, inArray, lte } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { policyDocuments, policyVersions, type PolicyContentFormat } from "./schema.js";

export const PUBLIC_TERMS_SLUG = "terms-of-use";

export interface PublicTermsView {
  title: string;
  versionLabel: string;
  effectiveAt: Date;
  bodyText: string;
  contentFormat: PolicyContentFormat;
}

export function createPublicTerms(deps: ModuleDeps) {
  return async function publicTerms(): Promise<PublicTermsView | null> {
    const now = deps.clock.now();
    const [doc] = await deps.db
      .select({ id: policyDocuments.id, title: policyDocuments.title })
      .from(policyDocuments)
      .where(
        and(
          eq(policyDocuments.slug, PUBLIC_TERMS_SLUG),
          eq(policyDocuments.active, true),
          eq(policyDocuments.kind, "standard"),
          inArray(policyDocuments.audience, ["all", "customer"]),
        ),
      )
      .limit(1);
    if (!doc) return null;

    const [ver] = await deps.db
      .select({
        versionLabel: policyVersions.versionLabel,
        effectiveAt: policyVersions.effectiveAt,
        bodyText: policyVersions.bodyText,
        contentFormat: policyVersions.contentFormat,
      })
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
      .limit(1);
    if (!ver) return null;

    return {
      title: doc.title,
      versionLabel: ver.versionLabel,
      effectiveAt: ver.effectiveAt,
      bodyText: ver.bodyText,
      contentFormat: ver.contentFormat,
    };
  };
}
