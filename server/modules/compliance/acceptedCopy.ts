/**
 * Increment 21 (R25-R28): stamped accepted policy copies.
 * Owner: identity maintainer.
 *
 * - R25: a copy is written when the document has `stampAcceptedCopy` on OR the document is the policy selected in
 *   `orders.agreement_gate` (enabled) at acceptance time. The stamp is never spliced into the policy text.
 * - R26: the copy is written in the SAME transaction as a NEW portal `policy_acceptances` row (account policies and
 *   the welcome wizard). Replays and the portable import write none; per-order acknowledgements
 *   (`order_policy_acceptances`) never get one (LA4/L11). A copy failure fails the acceptance.
 * - R27: canonical JSON, AES-GCM with AAD `policy_accepted_copies.copy:<publicId>`, HMAC `copyMac` via
 *   `crypto.pseudonym`. Append-only; the customer purge only nulls `copyEnc`. Not exported by portable migrations.
 * - R28: reads verify the MAC first (`ACCEPTED_COPY_INTEGRITY` + ops alert on mismatch), return the copy and a read-time
 *   SHA-256 fingerprint, and audit `policy.accepted_copy.viewed`. The copy and the signer name are never logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { and, desc, eq, max } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import { DomainError, notFound } from "../../core/errors.js";
import { ulid } from "../../core/ids.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { readSetting } from "../platform/index.js";
import { PLATFORM_BUSINESS_TIME_ZONE } from "../platform/settings.js";
import { hashPolicyContent } from "./domain.js";
import { policyAcceptedCopies, policyAcceptances } from "./schema.js";
import { INVOICE_ISSUER_NAME } from "./settings.js";
import { loadAccountDisplayName, type EffectiveTypedSignatureGateSnapshot } from "./signatureNameCheck.js";

export const ACCEPTED_COPY_STAMP_FORMAT = 1;
export const ACCEPTED_COPY_MAC_PURPOSE = "compliance.policy_accepted_copy";
export const acceptedCopyAad = (copyPublicId: string) => `policy_accepted_copies.copy:${copyPublicId}`;

/** The stamped copy (canonical JSON field set, stamp format 1). */
export interface AcceptedPolicyCopy {
  bodyText: string;
  contentFormat: string;
  title: string;
  versionLabel: string;
  legalEntity: string;
  signerName: string | null;
  acceptedAtUtc: string;
  displayTimeZone: string;
  displayedAt: string;
  method: string;
}

export type AcceptedCopyState = "available" | "erased" | "none";

type IntegrityReason = "ACCEPTED_COPY_DECRYPT_FAILED" | "ACCEPTED_COPY_MAC_MISMATCH";
interface ReadContext {
  actor: { userId: number; role: SessionPrincipal["role"] };
  acceptancePublicId: string;
  viewerRole: "customer" | "staff";
}

/** An earlier copy of the same acceptance (staff history; metadata only). */
export interface AcceptedCopyHistoryItem {
  copyPublicId: string;
  sequence: number;
  method: string;
  createdAt: Date;
  erased: boolean;
}

export interface AcceptedCopyView {
  acceptancePublicId: string;
  state: AcceptedCopyState;
  /** Evidence kept after erasure. Null when no copy was ever made. */
  copyPublicId: string | null;
  /** 1, 2, ... (a typed-signature upgrade adds a copy). Null when no copy exists. */
  sequence: number | null;
  method: string | null;
  /** True when a later copy exists (staff opened an earlier copy by its public id). */
  superseded: boolean;
  sourceContentHash: string | null;
  createdAt: Date | null;
  erasedAt: Date | null;
  copy: AcceptedPolicyCopy | null;
  /** SHA-256 of the decrypted canonical JSON, computed at read time ("Copy fingerprint"). */
  fingerprint: string | null;
  /** Staff reads only: the other copies of this acceptance, newest first. Customers always get []. */
  history: AcceptedCopyHistoryItem[];
}

/** R25: the effective stamping rule (flag OR the enabled agreement-gate policy). */
export function stampsAcceptedCopy(
  doc: { publicId: string; stampAcceptedCopy: boolean },
  gate: Pick<EffectiveTypedSignatureGateSnapshot, "enabled" | "policyPublicId">,
): boolean {
  return doc.stampAcceptedCopy || isAgreementGatePolicy(doc, gate);
}

export function isAgreementGatePolicy(
  doc: { publicId: string },
  gate: Pick<EffectiveTypedSignatureGateSnapshot, "enabled" | "policyPublicId">,
): boolean {
  return gate.enabled && gate.policyPublicId === doc.publicId;
}

const SPACES = /[\u00a0\u202f]/gu;

/**
 * Local stamp for an instant in an IANA zone. The abbreviation and offset come from the instant itself
 * (America/New_York gives EST in winter and EDT in summer). Example: "December 20, 2026, 3:49 AM EST (UTC-05:00)".
 */
export function formatStampInstant(instant: Date, timeZone: string): { displayedAt: string; abbreviation: string; offset: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h12",
    timeZoneName: "short",
  }).formatToParts(instant);
  // Assembled from parts so the result does not depend on the ICU version's connector words.
  const part = (type: Intl.DateTimeFormatPartTypes) => (parts.find((p) => p.type === type)?.value ?? "").replace(SPACES, " ");
  const abbreviation = part("timeZoneName") || "UTC";
  const local = `${part("month")} ${part("day")}, ${part("year")}, ${part("hour")}:${part("minute")} ${part("dayPeriod")}`;
  const rawOffset = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(instant).find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  const offset = rawOffset === "GMT" || rawOffset === "UTC" ? "+00:00" : rawOffset.replace(/^(GMT|UTC)/u, "");
  return { displayedAt: `${local} ${abbreviation} (UTC${offset})`, abbreviation, offset };
}

/** Canonical JSON: fixed field order (alphabetical), no whitespace. */
export function canonicalCopyJson(copy: AcceptedPolicyCopy): string {
  const ordered: Record<string, unknown> = {};
  for (const key of Object.keys(copy).sort()) ordered[key] = copy[key as keyof AcceptedPolicyCopy];
  return JSON.stringify(ordered);
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

/**
 * R26/R27: write a copy inside the acceptance transaction, for a NEW acceptance row or a typed-signature upgrade of an
 * existing one. The caller holds the acceptance row lock (FOR UPDATE), so the next `sequence` is race-free; the unique
 * (acceptanceId, sequence) index backs it up. Throws to fail the acceptance or upgrade.
 */
export async function writeAcceptedCopyInTx(
  deps: ModuleDeps,
  tx: Tx,
  input: {
    acceptance: { id: number; userId: number; acceptedAt: Date; method: string };
    doc: { title: string };
    ver: { id: number; contentHash: string; bodyText: string; contentFormat: string; versionLabel: string };
    cleanedSignerName: string | null;
  },
): Promise<{ copyPublicId: string }> {
  const { acceptance, doc, ver } = input;
  if (hashPolicyContent(ver.bodyText) !== ver.contentHash) {
    throw new DomainError("CONFLICT", "ACCEPTED_COPY_SOURCE_MISMATCH", "This policy could not be recorded. Please reload and try again.");
  }
  const [legalEntity, displayTimeZone] = await Promise.all([
    readSetting(deps.settings, INVOICE_ISSUER_NAME, tx),
    readSetting(deps.settings, PLATFORM_BUSINESS_TIME_ZONE, tx),
  ]);
  const signerName = input.cleanedSignerName ?? (await loadAccountDisplayName(deps, acceptance.userId, tx));
  const copy: AcceptedPolicyCopy = {
    bodyText: ver.bodyText,
    contentFormat: ver.contentFormat,
    title: doc.title,
    versionLabel: ver.versionLabel,
    legalEntity,
    signerName,
    acceptedAtUtc: acceptance.acceptedAt.toISOString(),
    displayTimeZone,
    displayedAt: formatStampInstant(acceptance.acceptedAt, displayTimeZone).displayedAt,
    method: acceptance.method,
  };
  const json = canonicalCopyJson(copy);
  const copyPublicId = ulid(deps.clock.now().getTime());
  const [last] = await tx.select({ sequence: max(policyAcceptedCopies.sequence) }).from(policyAcceptedCopies)
    .where(eq(policyAcceptedCopies.acceptanceId, acceptance.id));
  await tx.insert(policyAcceptedCopies).values({
    publicId: copyPublicId,
    acceptanceId: acceptance.id,
    policyVersionId: ver.id,
    sequence: (last?.sequence ?? 0) + 1,
    method: acceptance.method,
    sourceContentHash: ver.contentHash,
    stampFormat: ACCEPTED_COPY_STAMP_FORMAT,
    copyEnc: deps.crypto.encrypt(json, acceptedCopyAad(copyPublicId)),
    copyMac: deps.crypto.pseudonym(json, ACCEPTED_COPY_MAC_PURPOSE),
    createdAt: deps.clock.now(),
  });
  return { copyPublicId };
}

function macMatches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createAcceptedCopyReader(deps: ModuleDeps) {
  async function integrityFailure(ctx: ReadContext, copyPublicId: string, reasonCode: IntegrityReason): Promise<never> {
    deps.logger.error("Accepted policy copy failed its integrity check", { reasonCode, copyPublicId });
    // L-C1: the security audit event comes first, so the failure reaches the audit log and SIEM even if the alert fails.
    // Acceptance public id and reason code only: no copy content, no name.
    await deps.audit.record({
      category: "security",
      eventName: "policy.accepted_copy.integrity_failed",
      action: "view",
      outcome: "failed",
      severity: "ERROR",
      reasonCode,
      actor: ctx.actor,
      resource: { type: "policy_acceptance", publicId: ctx.acceptancePublicId },
      attributes: { viewer_role: ctx.viewerRole },
    });
    try {
      await deps.services.opsAlerts?.emit?.({
        source: "compliance",
        severity: "error",
        dedupKey: `accepted_copy:${copyPublicId}`,
        code: "ACCEPTED_COPY_INTEGRITY",
        title: "A stamped policy copy failed its integrity check",
        text: `Stored copy ${copyPublicId} does not match its integrity code. The copy was not shown.`,
      });
    } catch (error) {
      deps.logger.error("Accepted policy copy alert failed", {
        reasonCode: "ACCEPTED_COPY_INTEGRITY_ALERT_FAILED", copyPublicId, errorName: error instanceof Error ? error.name : "unknown",
      });
    }
    throw new DomainError("CONFLICT", "ACCEPTED_COPY_INTEGRITY", "This copy can't be shown right now. Please contact our team.");
  }

  async function view(
    acceptance: { id: number; publicId: string },
    handle: DbOrTx,
    options: { copyPublicId?: string | undefined; withHistory: boolean; ctx: ReadContext },
  ): Promise<AcceptedCopyView> {
    const rows = await handle.select().from(policyAcceptedCopies)
      .where(eq(policyAcceptedCopies.acceptanceId, acceptance.id))
      .orderBy(desc(policyAcceptedCopies.sequence));
    const latest = rows[0];
    const row = options.copyPublicId === undefined ? latest : rows.find((r) => r.publicId === options.copyPublicId);
    if (options.copyPublicId !== undefined && !row) throw notFound("ACCEPTED_COPY_NOT_FOUND");
    const history: AcceptedCopyHistoryItem[] = options.withHistory
      ? rows.filter((r) => r !== row).map((r) => ({
        copyPublicId: r.publicId, sequence: r.sequence, method: r.method, createdAt: r.createdAt, erased: r.copyEnc === null,
      }))
      : [];
    const base = { acceptancePublicId: acceptance.publicId, copy: null, fingerprint: null, history };
    if (!row) {
      return { ...base, state: "none", copyPublicId: null, sequence: null, method: null, superseded: false, sourceContentHash: null, createdAt: null, erasedAt: null };
    }
    const evidence = {
      copyPublicId: row.publicId, sequence: row.sequence, method: row.method, superseded: row !== latest,
      sourceContentHash: row.sourceContentHash, createdAt: row.createdAt, erasedAt: row.erasedAt,
    };
    if (row.copyEnc === null) return { ...base, ...evidence, state: "erased" };
    let json: string;
    try {
      json = deps.crypto.decrypt(row.copyEnc, acceptedCopyAad(row.publicId));
    } catch {
      return integrityFailure(options.ctx, row.publicId, "ACCEPTED_COPY_DECRYPT_FAILED");
    }
    if (!macMatches(row.copyMac, deps.crypto.pseudonym(json, ACCEPTED_COPY_MAC_PURPOSE))) return integrityFailure(options.ctx, row.publicId, "ACCEPTED_COPY_MAC_MISMATCH");
    return { ...base, ...evidence, state: "available", copy: JSON.parse(json) as AcceptedPolicyCopy, fingerprint: sha256(json) };
  }

  async function audit(actor: { userId: number; role: SessionPrincipal["role"] }, acceptancePublicId: string, viewerRole: "customer" | "staff", result: AcceptedCopyView) {
    if (result.state !== "available") return;
    await deps.audit.record({
      category: "business",
      eventName: "policy.accepted_copy.viewed",
      action: "view",
      outcome: "completed",
      actor,
      resource: { type: "policy_acceptance", publicId: acceptancePublicId },
      // L-C3: which copy was read (a staff read of an earlier copy is traceable).
      attributes: { viewer_role: viewerRole, copy_sequence: result.sequence },
    });
  }

  return {
    /** R28: the signed-in user's own portal acceptance only; anything else is NOT_FOUND. */
    async forOwner(principal: SessionPrincipal, input: { acceptancePublicId: string }): Promise<AcceptedCopyView> {
      const [acceptance] = await deps.db.select({ id: policyAcceptances.id, publicId: policyAcceptances.publicId })
        .from(policyAcceptances)
        .where(and(eq(policyAcceptances.publicId, input.acceptancePublicId), eq(policyAcceptances.userId, principal.userId)))
        .limit(1);
      if (!acceptance) throw notFound("ACCEPTANCE_NOT_FOUND");
      // Customers always get the latest copy only (no history, no copy selection).
      const result = await view(acceptance, deps.db, {
        withHistory: false,
        ctx: { actor: { userId: principal.userId, role: principal.role }, acceptancePublicId: acceptance.publicId, viewerRole: "customer" },
      });
      await audit({ userId: principal.userId, role: principal.role }, acceptance.publicId, "customer", result);
      return result;
    },
    /** R28: staff read after `policies.acceptances.read` authorization by the caller. */
    async forStaff(
      actor: { userId: number; role: "staff" | "admin" },
      input: { acceptancePublicId: string; copyPublicId?: string | undefined },
    ): Promise<AcceptedCopyView> {
      const [acceptance] = await deps.db.select({ id: policyAcceptances.id, publicId: policyAcceptances.publicId })
        .from(policyAcceptances)
        .where(eq(policyAcceptances.publicId, input.acceptancePublicId))
        .limit(1);
      if (!acceptance) throw notFound("ACCEPTANCE_NOT_FOUND");
      const result = await view(acceptance, deps.db, {
        copyPublicId: input.copyPublicId,
        withHistory: true,
        ctx: { actor, acceptancePublicId: acceptance.publicId, viewerRole: "staff" },
      });
      await audit(actor, acceptance.publicId, "staff", result);
      return result;
    },
  };
}

export type AcceptedCopyReader = ReturnType<typeof createAcceptedCopyReader>;
