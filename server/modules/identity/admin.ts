/**
 * Customer + staff administration, customer search, portable-import hooks.
 * Every method re-checks the capability server-side (defence in depth behind the router guards) and every
 * mutation is audited inside its transaction (audit failure ⇒ no write).
 */
import { assertFactoryResetNotHeld } from "../factoryReset/gate.js";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { conflict, DomainError, forbidden, notFound, validation } from "../../core/errors.js";
import type { DbOrTx, SessionPrincipal, Tx } from "../../core/types.js";
import { roleHasCapability, STEP_UP_CAPABILITIES, type Capability } from "../../../shared/capabilities.js";
import { STEP_UP_MAX_AGE_MS } from "../../trpc/trpc.js";
import type { UserRole } from "../../../shared/domain.js";
import type { AuthInternals, AuthService } from "./auth.js";
import { CUSTOMER_REF_PATTERN, namePrefixes, normalizeEmail, normalizeName, type NameInput, type NameParts } from "./normalize.js";
import type { ApiCaller, ApiListQuery, ApiPage, CustomerDto } from "../publicApi/ports.js";
import { customerRefHistory, customerRefReservations, USER_STATUSES, users, type UserRow, type UserStatus } from "./schema.js";
import { RESEND_MIN_INTERVAL_MS } from "./settings.js";
import { isSystemStatusReasonCode, liveUserPredicate, notFactoryResetTombstone } from "./live.js";
import type { MfaMethod } from "../../../shared/mfaMethod.js";
import { isMfaMethod, mfaStateOf, promotionRefused } from "./mfaMethod.js";
import { cleanTrashReason, DELETED_ACCOUNT_NAME, tombstoneColumns, tombstoneEmail } from "./trash.js";
import { customerRefErasureToken, emailIndexOf, GENERATED_CUSTOMER_REF_PATTERN, generateCustomerRef, nameAad, nameColumns, namePartColumns, namePartsOf, namePrefixIndex, toView } from "./users.js";

export interface CustomerListItem {
  publicId: string;
  customerRef: string | null;
  name: string;
  email: string;
  status: UserStatus;
  role: UserRole;
  emailVerified: boolean;
  createdAt: Date;
  /** Optimistic-concurrency version (pass as expectedVersion to role/reference changes). */
  version: number;
  /** Increment 17 (R21): stored verification method. PRESENT ONLY when the caller's live role is admin. */
  mfaMethod?: MfaMethod;
  /** Increment 17 (R21): what actually applies (authenticator for admins/external). PRESENT ONLY for admin callers. */
  effectiveMfaMethod?: MfaMethod;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

const MAX_LIMIT = 100;
/** Increment 24: raw rows one picker page or one selection match may read (name prefixes over-select). */
const PICKER_RAW_BUDGET = 1000;
export const MATCH_RAW_BUDGET = 20_000;

/**
 * Increment 24 test seam (D10): the raw-row budget a selection match actually uses. A caller may only LOWER it; a
 * larger value is capped at MATCH_RAW_BUDGET; anything but a safe integer >= 1 (fractions, 0, negatives, NaN,
 * infinities, none) is MATCH_RAW_BUDGET, so `.limit()` never sees a fractional value.
 */
export function effectiveMatchRawBudget(requested?: number): number {
  return requested !== undefined && Number.isSafeInteger(requested) && requested >= 1 ? Math.min(requested, MATCH_RAW_BUDGET) : MATCH_RAW_BUDGET;
}

export interface PortableCustomerFilter {
  query?: string;
  status?: UserStatus;
}

export function encodeCursor(id: number): string {
  return Buffer.from(`c1:${id}`, "utf8").toString("base64url");
}
export function decodeCursor(cursor: string | undefined | null): number | null {
  if (!cursor) return null;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(cursor)) throw validation("INVALID_CURSOR", "The list position is not valid. Reload the list.");
  const match = /^c1:(\d{1,15})$/.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  if (!match) throw validation("INVALID_CURSOR", "The list position is not valid. Reload the list.");
  return Number(match[1]);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Increment 16: SQL flags for the bulk conversion (case-sensitive match of the generated shape; erased accounts). */
const standardSql = sql<number>`COALESCE(${users.customerRef} IS NOT NULL AND REGEXP_LIKE(${users.customerRef}, '^RPCUS-[A-Z0-9]{7}-[A-Z0-9]{8}$', 'c'), 0)`;
/** Null-safe throughout (`<=>`): ordinary accounts have status_reason_code NULL and must evaluate to 0, never NULL. */
/** L-25i: structural only (timestamps); a PURGED reason code alone never marks a row erased. */
const erasedSql = sql<number>`(${users.purgedAt} IS NOT NULL OR ${users.purgeStartedAt} IS NOT NULL)`;
/** Increment 16: result of one bulk conversion call. `remaining` counts every customer still not converted (incl. failed). */
export type StandardiseRunResult = { converted: number; failed: number; remaining: number; nextCursor: string | null; done: boolean };

/** The ONE predicate for "still to convert": preview, candidate selection and `remaining` all use it. */
const toConvertWhere = sql`(${users.role} = 'customer' AND ${standardSql} = 0 AND ${erasedSql} = 0)`;
const alreadyStandardWhere = sql`(${users.role} = 'customer' AND ${standardSql} = 1)`;
const skippedNoNameWhere = sql`(${users.role} = 'customer' AND ${standardSql} = 0 AND ${erasedSql} = 1)`;
/** Name erased or being erased (tombstone / permanent deletion started): never converted. */
function isErasedRow(row: Pick<UserRow, "purgedAt" | "purgeStartedAt">): boolean {
  return row.purgedAt !== null || row.purgeStartedAt !== null;
}

export function createAdminService(i: AuthInternals, auth: AuthService) {
  const { deps, repo, tokens, sessions, mfa } = i;
  const preview = (path: string) => (deps.config.deploymentProfile === "preview" ? { previewLink: path } : {});

  async function require(principal: SessionPrincipal, capability: Capability, path: string): Promise<void> {
    if (principal.state !== "full" || !roleHasCapability(principal.role, capability)) {
      try {
        await deps.audit.record({
          category: "security",
          eventName: "authz.access.denied",
          action: "authorize",
          outcome: "denied",
          severity: "WARN",
          reasonCode: "CAPABILITY_NOT_GRANTED",
          resource: { type: "procedure" },
          attributes: { procedure: path },
        });
      } catch {
        /* refusal stands regardless */
      }
      throw forbidden("CAPABILITY_NOT_GRANTED");
    }
  }

  /** R21: reading a verification method is administrator-only (live role, full session). */
  const mayReadMfaMethod = (principal: SessionPrincipal) => principal.state === "full" && principal.role === "admin";

  function listItem(row: UserRow, opts: { mfa: boolean }): CustomerListItem {
    const view = toView(deps.crypto, row);
    return {
      publicId: view.publicId,
      customerRef: view.customerRef,
      name: view.name,
      email: view.email,
      status: view.status,
      role: view.role,
      emailVerified: view.emailVerified,
      createdAt: view.createdAt,
      version: row.version,
      ...(opts.mfa ? { mfaMethod: mfaStateOf(row).stored, effectiveMfaMethod: mfaStateOf(row).effective } : {}),
    };
  }

  /**
   * Search conditions (documented strategy): exact e-mail via blind index; reference prefix; name-token prefix.
   * Increment 16: an exact RETIRED customer ID (e.g. the ID before "convert to the standard format") also finds the
   * customer, through the indexed, permanent `customer_ref_reservations` row (exact match only, no prefix).
   * `keep(row)` is the post-filter for name matches that the blind prefix index over-selects.
   */
  async function searchCondition(query: string, tx?: DbOrTx): Promise<{ where: SQL | undefined; keep: (row: { id: number; name: () => string; customerRef: string | null }) => boolean }> {
    const q = query.normalize("NFC").trim();
    const all = () => true;
    if (q.includes("@")) return { where: eq(users.emailIndex, emailIndexOf(deps.crypto, normalizeEmail(q))), keep: all };
    const conditions: SQL[] = [];
    const upper = q.toUpperCase();
    if (/^[A-Z0-9-]{1,32}$/.test(upper)) conditions.push(like(users.customerRef, `${escapeLike(upper)}%`));
    const retired = new Set<number>();
    if (CUSTOMER_REF_PATTERN.test(upper)) {
      const rows = await (tx ?? deps.db)
        .select({ userId: customerRefReservations.userId })
        .from(customerRefReservations)
        .where(and(eq(customerRefReservations.reference, upper), isNotNull(customerRefReservations.retiredAt)))
        .limit(1);
      for (const row of rows) retired.add(row.userId);
      if (retired.size > 0) conditions.push(inArray(users.id, [...retired]));
    }
    const lowered = normalizeName(q).toLowerCase();
    const prefix = namePrefixes(lowered).first;
    let nameFilter: ((name: string) => boolean) | undefined;
    if (prefix) {
      const idx = namePrefixIndex(deps.crypto, prefix);
      conditions.push(eq(users.nameFirstPrefixIndex, idx), eq(users.nameLastPrefixIndex, idx));
      const needle = lowered.split(" ")[0] ?? lowered;
      nameFilter = (name) => normalizeName(name).toLowerCase().split(" ").some((token) => token.startsWith(needle));
    }
    if (conditions.length === 0) return { where: eq(users.id, -1), keep: all };
    const keep = nameFilter
      ? (row: { id: number; name: () => string; customerRef: string | null }) =>
          retired.has(row.id) || (row.customerRef ?? "").startsWith(upper) || nameFilter(row.name())
      : all;
    return { where: or(...conditions), keep };
  }

  async function listUsers(
    roles: readonly UserRole[],
    input: { query?: string; status?: UserStatus; cursor?: string; limit?: number },
    opts: { mfa: boolean },
  ): Promise<Page<CustomerListItem>> {
    const limit = Math.min(Math.max(input.limit ?? 25, 1), MAX_LIMIT);
    const after = decodeCursor(input.cursor);
    const conditions: (SQL | undefined)[] = [inArray(users.role, [...roles]), liveUserPredicate()];
    if (input.status) conditions.push(eq(users.status, input.status));
    if (after !== null) conditions.push(lt(users.id, after));
    let keep: (row: { id: number; name: () => string; customerRef: string | null }) => boolean = () => true;
    if (input.query && input.query.trim().length > 0) {
      const search = await searchCondition(input.query);
      conditions.push(search.where);
      keep = search.keep;
    }
    const rows = await deps.db
      .select()
      .from(users)
      .where(and(...conditions))
      .orderBy(desc(users.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const items = page
      .map((row) => ({ row, item: listItem(row, opts) }))
      .filter(({ row, item }) => keep({ id: row.id, name: () => item.name, customerRef: item.customerRef }))
      .map(({ item }) => item);
    return { items, nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null };
  }

  /**
   * Increment 24 (review L5): the ONE customer matcher shared by the portable picker, the selection preview and the
   * export snapshot. Live customers only, newest first, the same search rules as `listUsers`, every read in `db`
   * (the caller's snapshot). Counts KEPT rows (after the name post-filter) and stops at `want`; reads at most
   * `rawBudget` raw rows so a broad name prefix cannot turn into an unbounded scan.
   */
  async function scanCustomers(
    db: DbOrTx,
    filter: PortableCustomerFilter,
    opts: { before: number | null; want: number; rawBudget: number },
  ): Promise<{ rows: UserRow[]; lastScannedId: number | null; exhausted: boolean; budgetHit: boolean }> {
    const conditions: (SQL | undefined)[] = [eq(users.role, "customer"), liveUserPredicate()];
    if (filter.status) conditions.push(eq(users.status, filter.status));
    let keep: (row: { id: number; name: () => string; customerRef: string | null }) => boolean = () => true;
    if (filter.query && filter.query.trim().length > 0) {
      const search = await searchCondition(filter.query, db);
      conditions.push(search.where);
      keep = search.keep;
    }
    const rows: UserRow[] = [];
    let before = opts.before;
    let scanned = 0;
    let exhausted = false;
    while (rows.length < opts.want && scanned < opts.rawBudget) {
      const chunk = Math.min(200, opts.rawBudget - scanned);
      const batch = await db
        .select()
        .from(users)
        .where(and(...conditions, before !== null ? lt(users.id, before) : undefined))
        .orderBy(desc(users.id))
        .limit(chunk);
      let index = 0;
      for (const row of batch) {
        index += 1;
        scanned += 1;
        before = row.id;
        const view = toView(deps.crypto, row);
        if (keep({ id: row.id, name: () => view.name, customerRef: view.customerRef })) rows.push(row);
        if (rows.length >= opts.want) break;
      }
      if (batch.length < chunk && index === batch.length) {
        exhausted = true;
        break;
      }
    }
    return { rows, lastScannedId: before, exhausted, budgetHit: !exhausted && rows.length < opts.want };
  }

  /**
   * In-transaction authorization for every admin mutation (review ID-05). Locks the actor's and the target's
   * users rows in canonical id order (deterministic ⇒ two admins acting on each other serialize instead of
   * both passing their checks), then re-validates the actor from PERSISTED state under those locks: session
   * live and not rotated, role unchanged and still granting `capability`, no pending account steps, and —
   * for step-up capabilities — a fresh persisted step-up. Only then may the caller apply effects.
   */
  async function authorizeInTx(
    tx: Tx,
    principal: SessionPrincipal,
    /** One capability, or several that must ALL be granted (checked under the same single sorted lock). */
    capability: Capability | readonly Capability[],
    targetPublicId?: string,
    /** Increment 16: `includeTrashed` also finds a target in the trash (restorable); tombstones never. */
    opts: { includeTrashed?: boolean } = {},
  ): Promise<UserRow | null> {
    const capabilities: readonly Capability[] = typeof capability === "string" ? [capability] : capability;
    let targetId: number | null = null;
    if (targetPublicId !== undefined) {
      const visible = opts.includeTrashed ? isNull(users.purgedAt) : liveUserPredicate();
      const [peek] = await tx.select({ id: users.id }).from(users).where(and(eq(users.publicId, targetPublicId), visible)).limit(1);
      if (!peek) throw notFound("USER_NOT_FOUND");
      targetId = peek.id;
    }
    const ids = [...new Set([principal.userId, ...(targetId !== null ? [targetId] : [])])].sort((a, b) => a - b);
    const locked = await tx.select().from(users).where(inArray(users.id, ids)).orderBy(asc(users.id)).for("update");
    const current = await sessions.assertCurrent(principal, tx);
    const now = deps.clock.now().getTime();
    const stepUpAge = current.stepUpAt ? now - current.stepUpAt.getTime() : -1;
    const reason =
      current.pendingSteps.length > 0
        ? "ACCOUNT_STEPS_PENDING"
        : !capabilities.every((c) => roleHasCapability(current.role, c))
          ? "CAPABILITY_NOT_GRANTED"
          : capabilities.some((c) => STEP_UP_CAPABILITIES.has(c)) && !(stepUpAge >= 0 && stepUpAge <= STEP_UP_MAX_AGE_MS)
            ? "STEP_UP_REQUIRED"
            : null;
    if (reason) {
      if (reason === "STEP_UP_REQUIRED") throw new DomainError("FORBIDDEN", "STEP_UP_REQUIRED", "Confirm your identity again to continue.");
      throw forbidden(reason);
    }
    if (targetId === null) return null;
    const target = locked.find((row) => row.id === targetId);
    if (!target) throw notFound("USER_NOT_FOUND"); // deleted between peek and lock
    return target;
  }

  /** Increment 16: customers still to convert (not the generated shape, not erased). */
  async function remainingToStandardise(): Promise<number> {
    const [left] = await deps.db
      .select({ n: count() })
      .from(users)
      .where(toConvertWhere);
    return Number(left?.n ?? 0);
  }

  /**
   * Increment 16: a cheap single-flight guard (one bulk run at a time in this process, bounded to 5 minutes so a stuck
   * call cannot block the button forever). It is NOT a correctness mechanism and holds no database connection:
   * every customer is re-checked under its own row lock, so overlapping runs (other processes) are still safe.
   */
  let standardiseRunningSince: number | null = null;
  async function withStandardiseLock<T>(work: () => Promise<T>): Promise<T> {
    const now = deps.clock.now().getTime();
    if (standardiseRunningSince !== null && now - standardiseRunningSince < 5 * 60_000) {
      throw conflict("STANDARDISE_BUSY", "A conversion is already running. Try again in a moment.");
    }
    const mine = now;
    standardiseRunningSince = mine;
    try {
      return await work();
    } finally {
      if (standardiseRunningSince === mine) standardiseRunningSince = null;
    }
  }

  /**
   * Increment 16: converts up to `limit` customers with id strictly after the cursor (ascending), each in its own
   * transaction. The cursor moves past failures, so a customer that keeps failing never starves the others.
   */
  async function standardiseBatch(principal: SessionPrincipal, limit: number, after: number | null): Promise<StandardiseRunResult> {
      const candidates = await deps.db
        .select({ id: users.id, publicId: users.publicId })
        .from(users)
        .where(and(toConvertWhere, after !== null ? gt(users.id, after) : undefined))
        .orderBy(asc(users.id))
        .limit(limit + 1);
      const more = candidates.length > limit;
      const batch = candidates.slice(0, limit);
      let converted = 0;
      let failed = 0;
      let raced = 0;
      for (const { publicId } of batch) {
        try {
          const done = await deps.db.transaction(async (tx) => {
            // Same canonical lock order as changeReference: actor and target rows in one FOR UPDATE, ordered by id.
            const row = await authorizeInTx(tx, principal, ["customers.read_all", "customers.reference.change"], publicId, { includeTrashed: true }).catch((error: unknown) => {
              if (error instanceof DomainError && error.reasonCode === "USER_NOT_FOUND") return null; // purged meanwhile
              throw error;
            });
            if (!row || row.role !== "customer" || isErasedRow(row) /* name erased or being erased: never converted */ || (row.customerRef !== null && GENERATED_CUSTOMER_REF_PATTERN.test(row.customerRef))) return false;
            const names = namePartsOf(deps.crypto, row);
            for (let attempt = 0; attempt < 6; attempt += 1) {
              const candidate = generateCustomerRef(names);
              if (!(await repo.isCustomerRefAvailable(candidate, tx))) continue;
              await applyReferenceChange(tx, principal, row, candidate, "FORMAT_STANDARDISED");
              return true;
            }
            throw new DomainError("UNAVAILABLE", "REFERENCE_GENERATION_FAILED", "A customer ID could not be generated. Please try again.");
          });
          if (done) converted += 1;
          else raced += 1;
        } catch (error) {
          // The actor lost the right (step-up expired, demoted, session ended): stop, nothing more is attempted.
          if (error instanceof DomainError && (error.code === "FORBIDDEN" || error.code === "UNAUTHENTICATED")) throw error;
          failed += 1;
          deps.logger.warn("identity.customer_ref.standardise_failed", { errorName: error instanceof Error ? error.name : "unknown", reasonCode: error instanceof DomainError ? error.reasonCode : "UNEXPECTED" });
        }
      }
      const remaining = await remainingToStandardise();
      await deps.db.transaction((tx) =>
        deps.audit.record(
          {
            category: "admin", eventName: "admin.customer.references_standardised", action: "update",
            outcome: failed > 0 ? "failed" : "completed", reasonCode: "FORMAT_STANDARDISED", resource: { type: "user" },
            safeCounts: { converted, failed, skipped_concurrent: raced, remaining, batch_limit: limit, more: more ? 1 : 0 },
          },
          tx,
        ),
      );
      const last = batch.at(-1);
      return { converted, failed, remaining, nextCursor: more && last ? encodeCursor(last.id) : null, done: !more };
  }

  /**
   * The one routine behind every customer ID change (changeReference and the increment 16 bulk conversion): reserve
   * the new value permanently, retire the old one (it stays reserved forever), history row, version + 1 and the
   * audit event, all in the caller's transaction. No name or ID values in audit attributes.
   */
  async function applyReferenceChange(tx: Tx, principal: SessionPrincipal, row: UserRow, newReference: string, reasonCode: string): Promise<{ customerRef: string; version: number }> {
    await repo.reserveRef(tx, newReference, row.id); // permanent reservation; fails for any current or retired value
    const now = deps.clock.now();
    if (row.customerRef) await repo.retireRef(tx, row.customerRef, now);
    await tx.update(users).set({ customerRef: newReference, version: row.version + 1 }).where(eq(users.id, row.id));
    await tx.insert(customerRefHistory).values({ userId: row.id, previousReference: row.customerRef, newReference, changedByUserId: principal.userId, reasonCode, changedAt: now });
    await deps.audit.record(
      { category: "admin", eventName: "admin.customer.reference_changed", action: "update", outcome: "completed", reasonCode, resource: { type: "user", publicId: row.publicId } },
      tx,
    );
    return { customerRef: newReference, version: row.version + 1 };
  }

  async function loadTarget(tx: Tx, principal: SessionPrincipal, capability: Capability | readonly Capability[], publicId: string, roles: readonly UserRole[]): Promise<UserRow> {
    const row = await authorizeInTx(tx, principal, capability, publicId);
    if (!row || !roles.includes(row.role)) throw notFound("USER_NOT_FOUND");
    return row;
  }

  async function sendInvitation(tx: Tx, row: UserRow): Promise<{ previewLink?: string }> {
    const view = toView(deps.crypto, row);
    const link = await tokens.issue(tx, row.id, "invitation");
    await deps.mailer.enqueue(
      { template: "auth.invitation", to: { userId: row.id }, vars: { name: view.greetingName ?? view.name, link: link.url }, idempotencyKey: link.mailKey, expiresAt: link.expiresAt },
      tx,
    );
    return preview(link.path);
  }

  async function setStatus(
    principal: SessionPrincipal,
    publicId: string,
    status: "active" | "suspended" | "deactivated",
    reasonCode: string,
    roles: readonly UserRole[],
    eventName: string,
    capability: Capability,
  ): Promise<{ status: UserStatus }> {
    // L-25i: system reason codes (PURGED, FACTORY_RESET, ...) are never stored by a status change, from any caller.
    if (isSystemStatusReasonCode(reasonCode)) throw validation("INVALID_INPUT", "That reason code is reserved for the system.");
    return deps.db.transaction(async (tx) => {
      // Break-glass policy lock before any users lock (assurance contract, decision 3).
      if (roles.includes("admin")) await deps.services.assurance.lockLocalAdministratorPolicy(tx);
      const row = await loadTarget(tx, principal, capability, publicId, roles);
      if (row.id === principal.userId) throw conflict("SELF_STATUS_CHANGE", "You cannot change the status of your own account.");
      const next: UserStatus = status === "active" ? (row.passwordHash || row.status === "active" ? "active" : "pending_activation") : status;
      if (row.status === next) return { status: next };
      if (row.role === "admin" && row.status === "active" && next !== "active") {
        if ((await repo.countActiveAdmins(tx, row.id)) < 1) throw conflict("LAST_ADMIN", "At least one active administrator must remain.");
        await deps.services.assurance.assertLocalAdministratorMayLoseAccess(tx, row.id);
      }
      const now = deps.clock.now();
      await tx.update(users).set({ status: next, statusReasonCode: reasonCode, statusChangedAt: now, version: row.version + 1 }).where(eq(users.id, row.id));
      const revoked = next === "active" ? 0 : await sessions.revokeAllForUser(row.id, { reason: `status_${next}`, tx });
      if (next !== "active") await tokens.retireAll(tx, row.id, ["password_reset", "admin_set_password", "verify_email", "invitation"], "account_inactive");
      await deps.audit.record(
        {
          category: "admin",
          eventName,
          action: "transition",
          outcome: "completed",
          reasonCode,
          resource: { type: "user", publicId: row.publicId },
          safeCounts: { sessions_revoked: revoked },
          attributes: { from_status: row.status, to_status: next },
        },
        tx,
      );
      return { status: next };
    });
  }

  /* ---------------------------------------------------------------- public API v1 provider (package H port) */

  function customerDto(row: UserRow): CustomerDto {
    const view = toView(deps.crypto, row);
    return {
      id: view.publicId,
      customerRef: view.customerRef,
      displayName: view.name,
      email: view.email,
      status: view.status,
      createdAt: row.createdAt.toISOString(),
      updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
    };
  }

  /** API-key PII reads are durably audited as system (fail closed: no audit row ⇒ no data). */
  async function auditApiRead(caller: ApiCaller, eventName: string, results: number) {
    await deps.audit.record({
      category: "admin", eventName, action: "read", outcome: "completed",
      actor: { role: "system" }, correlationId: caller.requestId,
      attributes: { api_key: caller.keyPublicId, replay: caller.replay ? "yes" : "no" },
      safeCounts: { results },
    });
  }

  const apiCustomers = {
    /** Customers only (never staff/admin). Filters: `status`, `search` (exact e-mail, reference or name prefix). */
    async list(query: ApiListQuery, caller: ApiCaller): Promise<ApiPage<CustomerDto>> {
      const limit = Math.min(Math.max(query.limit, 1), MAX_LIMIT);
      const after = decodeCursor(query.cursor);
      const conditions: (SQL | undefined)[] = [eq(users.role, "customer"), liveUserPredicate()];
      const status = query.filter.status;
      if (status !== undefined) {
        if (!(USER_STATUSES as readonly string[]).includes(status)) throw validation("FILTER_INVALID", "Unknown status filter.", { field: "status" });
        conditions.push(eq(users.status, status as UserStatus));
      }
      if (query.updatedSince) conditions.push(gte(users.updatedAt, query.updatedSince));
      if (after !== null) conditions.push(lt(users.id, after));
      let keep: (row: { id: number; name: () => string; customerRef: string | null }) => boolean = () => true;
      const search = query.filter.search?.slice(0, 100);
      if (search && search.trim()) {
        const found = await searchCondition(search);
        conditions.push(found.where);
        keep = found.keep;
      }
      const rows = await deps.db.select().from(users).where(and(...conditions)).orderBy(desc(users.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const items = page
        .map((row) => ({ row, item: customerDto(row) }))
        .filter(({ row, item }) => keep({ id: row.id, name: () => item.displayName, customerRef: item.customerRef }))
        .map(({ item }) => item);
      await auditApiRead(caller, "api.customer.listed", items.length);
      return { items, nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1]!.id) : null };
    },
    async get(publicId: string, caller: ApiCaller): Promise<CustomerDto | null> {
      const [row] = await deps.db.select().from(users).where(and(eq(users.publicId, publicId), eq(users.role, "customer"), liveUserPredicate())).limit(1);
      await auditApiRead(caller, "api.customer.read", row ? 1 : 0);
      return row ? customerDto(row) : null;
    },
  };

  return {
    apiCustomers,
    /**
     * Internal (read views such as the acceptance log): ids of customers matching `query` with the same
     * matching as the customer search (exact e-mail, reference prefix, name-token prefix). No capability check
     * or audit here — the calling view authorizes and audits. At most `limit` (≤500) ids, newest first.
     */
    async findCustomerIds(query: string, opts: { status?: UserStatus; limit?: number; tx?: DbOrTx } = {}): Promise<number[]> {
      const limit = Math.min(Math.max(opts.limit ?? 500, 1), 500);
      if (!query.trim()) return [];
      const search = await searchCondition(query.slice(0, 100), opts.tx);
      const conditions: (SQL | undefined)[] = [eq(users.role, "customer"), liveUserPredicate(), search.where, opts.status ? eq(users.status, opts.status) : undefined];
      const rows = await (opts.tx ?? deps.db)
        .select({ id: users.id, publicId: users.publicId, nameEnc: users.nameEnc, customerRef: users.customerRef })
        .from(users)
        .where(and(...conditions))
        .orderBy(desc(users.id))
        .limit(limit);
      return rows
        .filter((r) => search.keep({ id: r.id, name: () => deps.crypto.decrypt(r.nameEnc, nameAad(r.publicId)), customerRef: r.customerRef }))
        .map((r) => r.id);
    },
    /**
     * Increment 16 (internal, read-only): the customer ID the user had at instant `at`, from the append-only
     * customer_ref_history (written with deps.clock.now(), never rewritten): the latest row with changed_at <= at →
     * its new_reference; else the earliest row after `at` → its previous_reference; else the current users.customer_ref.
     * Ties on changed_at are broken by row id. No capability check or audit (the caller authorizes); never logs values.
     */
    async customerRefAt(userId: number, at: Date, opts: { tx?: DbOrTx } = {}): Promise<string | null> {
      const db = opts.tx ?? deps.db;
      const [before] = await db
        .select({ ref: customerRefHistory.newReference })
        .from(customerRefHistory)
        .where(and(eq(customerRefHistory.userId, userId), lte(customerRefHistory.changedAt, at)))
        .orderBy(desc(customerRefHistory.changedAt), desc(customerRefHistory.id))
        .limit(1);
      if (before) return before.ref;
      const [after] = await db
        .select({ ref: customerRefHistory.previousReference })
        .from(customerRefHistory)
        .where(and(eq(customerRefHistory.userId, userId), gt(customerRefHistory.changedAt, at)))
        .orderBy(asc(customerRefHistory.changedAt), asc(customerRefHistory.id))
        .limit(1);
      if (after) return after.ref;
      const [row] = await db.select({ ref: users.customerRef, purgedAt: users.purgedAt }).from(users).where(eq(users.id, userId)).limit(1);
      if (row && row.ref === null && row.purgedAt !== null) {
        // Purged and never changed ID: answer the erasure token ("customer deleted"), never a fallback identifier.
        const [erased] = await db
          .select({ ref: customerRefReservations.reference })
          .from(customerRefReservations)
          .where(and(eq(customerRefReservations.userId, userId), like(customerRefReservations.reference, "erased:%")))
          .orderBy(desc(customerRefReservations.id))
          .limit(1);
        return erased?.ref ?? null;
      }
      return row?.ref ?? null;
    },
    /**
     * Increment 16 (internal, read-only): true iff `reference` is (or was) reserved for this user, including after a
     * purge replaced it with its erasure token. Caller authorizes.
     */
    async isCustomerRefOwnedBy(userId: number, reference: string, opts: { tx?: DbOrTx } = {}): Promise<boolean> {
      const [row] = await (opts.tx ?? deps.db)
        .select({ id: customerRefReservations.id })
        .from(customerRefReservations)
        .where(and(eq(customerRefReservations.userId, userId), inArray(customerRefReservations.reference, [reference, customerRefErasureToken(deps.crypto, reference)])))
        .limit(1);
      return row !== undefined;
    },
    /** Internal (SSO service): the same in-tx actor guard as every admin mutation. Not on tRPC. */
    authorizeInTx: authorizeInTx as (tx: Tx, principal: SessionPrincipal, capability: Capability, targetPublicId?: string) => Promise<UserRow | null>,
    async searchCustomers(principal: SessionPrincipal, input: { query?: string; status?: UserStatus; cursor?: string; limit?: number }) {
      await require(principal, "customers.read_all", "identity.searchCustomers");
      const page = await listUsers(["customer"], input, { mfa: mayReadMfaMethod(principal) });
      // Admin PII reads are durable and fail closed: no audit row ⇒ no data returned.
      await deps.audit.record({
        category: "admin",
        eventName: "admin.customer.searched",
        action: "search",
        outcome: "completed",
        safeCounts: { results: page.items.length },
      });
      return page;
    },

    async getCustomer(principal: SessionPrincipal, publicId: string) {
      await require(principal, "customers.read_all", "identity.admin.customers.get");
      const row = await repo.byPublicId(publicId);
      if (!row || row.role !== "customer") throw notFound("USER_NOT_FOUND");
      const history = await deps.db
        .select()
        .from(customerRefHistory)
        .where(eq(customerRefHistory.userId, row.id))
        .orderBy(desc(customerRefHistory.changedAt))
        .limit(50);
      const view = toView(deps.crypto, row);
      const activeSessions = await sessions.countLive(row.id);
      await deps.audit.record({ category: "admin", eventName: "admin.customer.viewed", action: "read", outcome: "completed", resource: { type: "user", publicId } });
      return {
        customer: { ...listItem(row, { mfa: mayReadMfaMethod(principal) }), firstName: view.firstName ?? "", lastName: view.lastName ?? "", preferredName: view.preferredName ?? null, namePartsStored: view.namePartsStored === true, mustChangePassword: view.mustChangePassword, hasPassword: view.hasPassword, version: row.version, statusReasonCode: row.statusReasonCode, statusChangedAt: row.statusChangedAt },
        activeSessions,
        referenceHistory: history.map((h) => ({ previousReference: h.previousReference, newReference: h.newReference, reasonCode: h.reasonCode, changedAt: h.changedAt })),
      };
    },

    async createCustomer(principal: SessionPrincipal, input: NameInput & { email: string; customerRef?: string }) {
      await require(principal, "customers.manage", "identity.admin.customers.create");
      return deps.db.transaction(async (tx) => {
        await authorizeInTx(tx, principal, "customers.manage");
        const created = await auth.insertUser(tx, {
          email: input.email,
          ...(input.nameParts ? { nameParts: input.nameParts } : { name: input.name }),
          role: "customer",
          status: "pending_activation",
          origin: "admin",
          customerRef: input.customerRef ?? null,
        });
        const row = (await repo.byId(created.id, { tx, forUpdate: true }))!;
        await tx.insert(customerRefHistory).values({ userId: created.id, previousReference: null, newReference: created.customerRef!, changedByUserId: principal.userId, reasonCode: "CREATED", changedAt: deps.clock.now() });
        const invitation = await sendInvitation(tx, row);
        await deps.audit.record(
          { category: "admin", eventName: "admin.customer.created", action: "create", outcome: "completed", resource: { type: "user", publicId: created.publicId } },
          tx,
        );
        return { customerId: created.publicId, customerRef: created.customerRef, ...invitation };
      });
    },

    async resendInvitation(principal: SessionPrincipal, publicId: string, roles: readonly UserRole[] = ["customer"]) {
      const capability: Capability = roles.includes("customer") ? "customers.manage" : "staff.manage";
      await require(principal, capability, "identity.admin.resendInvitation");
      return deps.db.transaction(async (tx) => {
        const row = await loadTarget(tx, principal, capability, publicId, roles);
        if (row.status !== "pending_activation") throw conflict("NOT_PENDING_ACTIVATION", "This account is already activated.");
        const last = await tokens.lastIssuedAt(tx, row.id, "invitation");
        if (last && deps.clock.now().getTime() - last.getTime() < RESEND_MIN_INTERVAL_MS) {
          throw new DomainError("RATE_LIMITED", "RESEND_TOO_SOON", "An invitation was sent moments ago. Please wait a minute before resending.", { retryAfterSeconds: 60 });
        }
        const invitation = await sendInvitation(tx, row);
        await deps.audit.record(
          { category: "admin", eventName: "admin.user.invitation_sent", action: "notify", outcome: "completed", resource: { type: "user", publicId } },
          tx,
        );
        return invitation;
      });
    },

    async setCustomerStatus(principal: SessionPrincipal, publicId: string, status: "active" | "suspended" | "deactivated", reasonCode: string) {
      await require(principal, "customers.manage", "identity.admin.customers.setStatus");
      return setStatus(principal, publicId, status, reasonCode, ["customer"], "admin.customer.status_changed", "customers.manage");
    },

    async setStaffStatus(principal: SessionPrincipal, publicId: string, status: "active" | "suspended" | "deactivated", reasonCode: string) {
      await require(principal, "staff.manage", "identity.admin.staff.setStatus");
      return setStatus(principal, publicId, status, reasonCode, ["staff", "admin"], "admin.staff.status_changed", "staff.manage");
    },

    async changeReference(principal: SessionPrincipal, publicId: string, newReference: string, expectedVersion: number, reasonCode: string) {
      await require(principal, "customers.reference.change", "identity.admin.customers.changeReference");
      return deps.db.transaction(async (tx) => {
        const row = await loadTarget(tx, principal, "customers.reference.change", publicId, ["customer"]);
        if (row.version !== expectedVersion) throw conflict("STALE_VERSION", "This customer was changed by someone else. Reload and try again.");
        if (row.customerRef === newReference) throw validation("REFERENCE_UNCHANGED", "The new reference is the same as the current one.");
        return applyReferenceChange(tx, principal, row, newReference, reasonCode);
      });
    },

    /**
     * Increment 16: counts for "Convert all customers to the standard ID format". Needs a role that holds
     * customers.reference.change (no step-up: it only counts). Customers only; trashed-but-restorable included.
     */
    async standardiseReferencesPreview(principal: SessionPrincipal): Promise<{ toConvert: number; alreadyStandard: number; skippedNoName: number }> {
      await require(principal, "customers.read_all", "identity.admin.customers.standardiseReferences.preview");
      await require(principal, "customers.reference.change", "identity.admin.customers.standardiseReferences.preview");
      const [row] = await deps.db
        .select({
          toConvert: sql<number>`COALESCE(SUM(CASE WHEN ${toConvertWhere} THEN 1 ELSE 0 END), 0)`,
          alreadyStandard: sql<number>`COALESCE(SUM(CASE WHEN ${alreadyStandardWhere} THEN 1 ELSE 0 END), 0)`,
          skippedNoName: sql<number>`COALESCE(SUM(CASE WHEN ${skippedNoNameWhere} THEN 1 ELSE 0 END), 0)`,
        })
        .from(users)
        .where(eq(users.role, "customer"));
      const out = { toConvert: Number(row?.toConvert ?? 0), alreadyStandard: Number(row?.alreadyStandard ?? 0), skippedNoName: Number(row?.skippedNoName ?? 0) };
      return out;
    },

    /**
     * Increment 16: converts up to `limit` customers whose ID is not the generated shape to a new
     * `RPCUS-NAME7-RAND8` from the CURRENT stored name, each in its own transaction through the same routine as
     * changeReference (reserve new, retire old, history, version + 1, audit FORMAT_STANDARDISED). Customers already
     * in the standard shape and erased accounts (purged / purge started) are skipped. Safe to repeat, to re-run after
     * an interruption and to run twice at once: each row is re-read under FOR UPDATE and skipped when it has meanwhile
     * been converted or erased (a lost race is neither converted nor failed). One summary audit event per call.
     */
    async standardiseReferencesRun(principal: SessionPrincipal, input: { limit: number; cursor?: string | null }): Promise<StandardiseRunResult> {
      await require(principal, "customers.read_all", "identity.admin.customers.standardiseReferences.run");
      await require(principal, "customers.reference.change", "identity.admin.customers.standardiseReferences.run");
      const limit = Math.min(Math.max(Math.trunc(input.limit), 1), 100);
      // Step-up and both capabilities are re-validated from persisted state before any work (and again per customer).
      await deps.db.transaction((tx) => authorizeInTx(tx, principal, ["customers.read_all", "customers.reference.change"]));
      // One run at a time per server process (in-memory single-flight flag, time bounded): a second caller gets
      // CONFLICT STANDARDISE_BUSY at once. No database lock and no pinned connection. Runs on separate processes stay
      // safe through the per-customer row lock and the reservation table.
      const after = decodeCursor(input.cursor);
      return withStandardiseLock(() => standardiseBatch(principal, limit, after));
    },

    /**
     * Increment 16: a candidate `RPCUS-NAME7-RAND8` from the customer's CURRENT stored first and last name, for
     * converting an existing customer one at a time. Reserves nothing and changes nothing; writes one name-free audit
     * event (admin.customer.reference_suggested). Needs customers.read_all + customers.reference.change and a fresh
     * step-up. The admin submits it through changeReference (audit, history). A new random part on every call.
     */
    async suggestReference(principal: SessionPrincipal, publicId: string): Promise<{ reference: string }> {
      // The candidate reveals name letters: the caller must also be allowed to read customers' names.
      await require(principal, "customers.read_all", "identity.admin.customers.suggestReference");
      await require(principal, "customers.reference.change", "identity.admin.customers.suggestReference");
      return deps.db.transaction(async (tx) => {
        // Both capabilities under the ONE canonical sorted actor+target lock (no separate actor-only lock first).
        const row = await loadTarget(tx, principal, ["customers.read_all", "customers.reference.change"], publicId, ["customer"]);
        const names = namePartsOf(deps.crypto, row);
        for (let attempt = 0; attempt < 6; attempt += 1) {
          const reference = generateCustomerRef(names);
          if (!(await repo.isCustomerRefAvailable(reference, tx))) continue;
          // Name-free trace of a name-revealing read: resource publicId only, never the ID or a name.
          await deps.audit.record(
            { category: "admin", eventName: "admin.customer.reference_suggested", action: "read", outcome: "completed", resource: { type: "user", publicId: row.publicId } },
            tx,
          );
          return { reference };
        }
        throw new DomainError("UNAVAILABLE", "REFERENCE_GENERATION_FAILED", "A customer ID could not be generated. Please try again.");
      });
    },

    async revokeUserSessions(principal: SessionPrincipal, publicId: string) {
      await require(principal, "sessions.revoke_any", "identity.admin.users.revokeSessions");
      return deps.db.transaction(async (tx) => {
        const row = await loadTarget(tx, principal, "sessions.revoke_any", publicId, ["customer", "staff", "admin"]);
        const revoked = await sessions.revokeAllForUser(row.id, {
          reason: "admin_revoked",
          tx,
          ...(row.id === principal.userId ? { exceptSessionId: principal.sessionId } : {}),
        });
        await deps.audit.record(
          { category: "security", eventName: "auth.session.revoked_all", action: "revoke", outcome: "completed", reasonCode: "ADMIN_REVOKED", resource: { type: "user", publicId }, safeCounts: { sessions_revoked: revoked } },
          tx,
        );
        return { revoked };
      });
    },

    async listStaff(principal: SessionPrincipal, input: { query?: string; status?: UserStatus; cursor?: string; limit?: number }) {
      await require(principal, "staff.manage", "identity.admin.staff.list");
      return listUsers(["staff", "admin"], input, { mfa: mayReadMfaMethod(principal) });
    },

    /** D1: administrator edits a customer's name parts (optimistic version). The audit says THAT it changed, never the name. */
    async updateCustomerName(principal: SessionPrincipal, publicId: string, input: { nameParts: NameParts; expectedVersion: number }): Promise<{ version: number }> {
      await require(principal, "customers.manage", "identity.admin.customers.updateName");
      return deps.db.transaction(async (tx) => {
        await authorizeInTx(tx, principal, "customers.manage");
        const row = await repo.byPublicId(publicId, { tx, forUpdate: true });
        if (!row || row.role !== "customer") throw notFound("USER_NOT_FOUND");
        if (row.version !== input.expectedVersion) throw conflict("STALE_VERSION", "This customer was changed by someone else. Reload and try again.");
        const before = namePartsOf(deps.crypto, row);
        const changed = !before.stored || before.firstName !== input.nameParts.firstName || before.lastName !== input.nameParts.lastName || before.preferredName !== input.nameParts.preferredName;
        if (!changed) return { version: row.version };
        await tx.update(users).set({ ...namePartColumns(deps.crypto, row.publicId, input.nameParts), version: row.version + 1 }).where(eq(users.id, row.id));
        await deps.audit.record(
          { category: "admin", eventName: "admin.customer.name_updated", action: "update", outcome: "completed", resource: { type: "user", publicId: row.publicId }, attributes: { name_changed: true, parts_were_stored: before.stored } },
          tx,
        );
        return { version: row.version + 1 };
      });
    },

    async createStaff(principal: SessionPrincipal, input: NameInput & { email: string; role: "staff" | "admin" }) {
      await require(principal, "staff.manage", "identity.admin.staff.create");
      return deps.db.transaction(async (tx) => {
        await authorizeInTx(tx, principal, "staff.manage");
        // Increment 25 (D10.4): no administrator creation while a factory reset holds the gate.
        if (input.role === "admin") await assertFactoryResetNotHeld(tx, deps.clock.now());
        const created = await auth.insertUser(tx, { email: input.email, ...(input.nameParts ? { nameParts: input.nameParts } : { name: input.name }), role: input.role, status: "pending_activation", origin: "admin" });
        const row = (await repo.byId(created.id, { tx, forUpdate: true }))!;
        const invitation = await sendInvitation(tx, row);
        await deps.audit.record(
          { category: "admin", eventName: "admin.staff.created", action: "create", outcome: "completed", resource: { type: "user", publicId: created.publicId }, attributes: { role: input.role } },
          tx,
        );
        return { userId: created.publicId, ...invitation };
      });
    },

    async changeRole(principal: SessionPrincipal, publicId: string, role: UserRole, expectedVersion: number) {
      await require(principal, "staff.manage", "identity.admin.staff.changeRole");
      const outcome = await deps.db.transaction(async (tx) => {
        await deps.services.assurance.lockLocalAdministratorPolicy(tx);
        // Increment 25 (D10.4): no role change while a factory reset holds the gate.
        await assertFactoryResetNotHeld(tx, deps.clock.now());
        const row = await loadTarget(tx, principal, "staff.manage", publicId, ["customer", "staff", "admin"]);
        if (row.id === principal.userId) throw conflict("SELF_ROLE_CHANGE", "You cannot change your own role.");
        if (row.version !== expectedVersion) throw conflict("STALE_VERSION", "This account was changed by someone else. Reload and try again.");
        if (row.role === role) return { role, version: row.version };
        if (row.role === "admin" && row.status === "active" && (await repo.countActiveAdmins(tx, row.id)) < 1) {
          throw conflict("LAST_ADMIN", "At least one active administrator must remain.");
        }
        if (row.role === "admin") await deps.services.assurance.assertLocalAdministratorMayLoseAccess(tx, row.id);
        // Increment 17 (R16/R19/R20): promotion to administrator — every path (staff role change and customer/staff
        // conversion) comes here. Locks held: policy singleton → target user (authorizeInTx); assurance takes its account
        // row next. Refused unless the account never stored an e-mail-capable method AND has an authenticator app or
        // passkey. The refusal is audited in this transaction, which then commits; the error is thrown after.
        if (role === "admin") {
          try {
            await mfa.assertPromotionEligibleInTx(tx, row);
          } catch (error) {
            const reason = error instanceof DomainError && error.reasonCode === "PROMOTION_REQUIRES_AUTHENTICATOR" ? error.details?.reason : undefined;
            if (reason !== "used_email_codes" && reason !== "no_authenticator") throw error;
            await deps.audit.record(
              {
                category: "admin", eventName: "admin.staff.role_change_refused", action: "update", outcome: "refused",
                reasonCode: "PROMOTION_REQUIRES_AUTHENTICATOR", resource: { type: "user", publicId },
                attributes: { reason, from_role: row.role, to_role: "admin" },
              },
              tx,
            );
            return { refused: reason } as const;
          }
        }
        let customerRef = row.customerRef;
        const firstAssignment = role === "customer" && !customerRef;
        if (firstAssignment) customerRef = await auth.claimNewRef(tx, row.id, namePartsOf(deps.crypto, row));
        await tx.update(users).set({ role, customerRef, version: row.version + 1 }).where(eq(users.id, row.id));
        // Increment 16: an existing account's FIRST customer ID is a history row (null → new) under the target row lock,
        // so orders anchored before it (anchor 0) keep resolving to "no customer ID" instead of moving to the new ID.
        if (firstAssignment) {
          await tx.insert(customerRefHistory).values({ userId: row.id, previousReference: null, newReference: customerRef!, changedByUserId: principal.userId, reasonCode: "ASSIGNED", changedAt: deps.clock.now() });
        }
        // Increment 17 (R1/R16): an administrator always uses the authenticator; e-mail codes are retired.
        const reset = role === "admin" ? await mfa.forceAuthenticatorInTx(tx, row, { reason: "role_changed", revokeSessions: false, actorUserId: principal.userId }) : null;
        // Increment 23 (D3.6, N3): only customers choose — staff (promotion clears it above) loses any pending choice.
        if (role !== "customer") await mfa.clearChoiceInTx(tx, row.id);
        // A privilege change invalidates every existing session of the target (re-authentication with MFA).
        const revoked = await sessions.revokeAllForUserLockedInTx(tx, row.id, "role_changed");
        await deps.audit.record(
          {
            category: "admin",
            eventName: "admin.staff.role_changed",
            action: "update",
            outcome: "completed",
            resource: { type: "user", publicId },
            safeCounts: { sessions_revoked: revoked },
            attributes: { from_role: row.role, to_role: role, mfa_method_reset: reset?.changed === true },
          },
          tx,
        );
        return { role, version: row.version + 1 + (reset?.changed ? 1 : 0) };
      });
      if ("refused" in outcome && outcome.refused) throw promotionRefused(outcome.refused);
      return { role: outcome.role as UserRole, version: outcome.version as number };
    },

    /* ----------------------------------------------------------- self-service (full session) */

    async updateOwnProfile(principal: SessionPrincipal, input: NameInput): Promise<void> {
      await deps.db.transaction(async (tx) => {
        const row = await repo.byId(principal.userId, { tx, forUpdate: true });
        if (!row) throw notFound("USER_NOT_FOUND");
        // D1: saving the profile stores the parts (accounts from before 08 stop deriving them lazily from here on).
        // A legacy `name` (pre-08 client) replaces the display name and clears stored parts (derived lazily again).
        const columns = input.nameParts
          ? namePartColumns(deps.crypto, row.publicId, input.nameParts)
          : { ...nameColumns(deps.crypto, row.publicId, input.name), firstNameEnc: null, lastNameEnc: null, preferredNameEnc: null };
        await tx.update(users).set({ ...columns, version: row.version + 1 }).where(eq(users.id, row.id));
        // D11 (increment 06): signature-name checks link here; the audit says THAT the name changed, never the name.
        await deps.audit.record(
          {
            category: "business", eventName: "identity.profile.updated", action: "update", outcome: "completed",
            resource: { type: "user", publicId: row.publicId }, attributes: { name_changed: true },
          },
          tx,
        );
      });
    },

    async revokeOwnSession(principal: SessionPrincipal, sessionId: string): Promise<void> {
      await deps.db.transaction(async (tx) => {
        await sessions.revokeOwn(principal.userId, sessionId, tx);
        await deps.audit.record(
          { category: "security", eventName: "auth.session.revoked", action: "revoke", outcome: "completed", reasonCode: "USER_REVOKED", resource: { type: "session", publicId: sessionId } },
          tx,
        );
      });
    },

    async revokeOtherSessions(principal: SessionPrincipal): Promise<number> {
      return deps.db.transaction(async (tx) => {
        const revoked = await sessions.revokeAllForUser(principal.userId, { exceptSessionId: principal.sessionId, reason: "user_revoked_others", tx });
        await deps.audit.record(
          { category: "security", eventName: "auth.session.revoked_all", action: "revoke", outcome: "completed", reasonCode: "USER_REVOKED_OTHERS", resource: { type: "user", publicId: principal.userPublicId }, safeCounts: { sessions_revoked: revoked } },
          tx,
        );
        return revoked;
      });
    },

    /* ----------------------------------------------------------- portable import/export hooks */

    async createPendingCustomer(
      input: {
        email: string; name: string; nameParts?: NameParts; customerRef?: string | null; publicId?: string; createdAt?: Date;
        /**
         * Increment 09 (portable import of trash state). purgedAt null → created already IN THE TRASH and suspended
         * (never live, cannot sign in, address stays reserved). purgedAt set → created as a TOMBSTONE (own placeholder
         * address; the given e-mail and names are ignored; customer ID kept as a reservation).
         */
        trash?: { trashedAt: Date; batchId: string | null; reason: string | null; purgedAt: Date | null } | null;
        /** Increment 17: the archived method (unknown → authenticator; email/both stamp the marker). Omitted → the new-customer default. */
        mfaMethod?: MfaMethod;
      },
      opts: { tx: Tx },
    ): Promise<{ userId: number; publicId: string; customerRef: string }> {
      const tx = opts.tx;
      const trash = input.trash ?? null;
      const tombstone = trash !== null && trash.purgedAt !== null;
      const now = deps.clock.now();
      const created = await auth.insertUser(tx, {
        email: tombstone ? tombstoneEmail(now) : input.email,
        name: tombstone ? DELETED_ACCOUNT_NAME : input.name,
        ...(input.nameParts && !tombstone ? { nameParts: input.nameParts } : {}),
        role: "customer", // never staff/admin from an archive
        status: "pending_activation", // never an automatically active account
        origin: "import",
        customerRef: input.customerRef ?? null,
        ...(input.publicId ? { publicId: input.publicId } : {}),
        ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        passwordHash: null, // no authentication material is ever imported
        ...(tombstone ? { mfaMethod: "authenticator" as const } : input.mfaMethod !== undefined ? { mfaMethod: isMfaMethod(input.mfaMethod) ? input.mfaMethod : ("authenticator" as const) } : {}),
      });
      await tx.insert(customerRefHistory).values({ userId: created.id, previousReference: null, newReference: created.customerRef!, changedByUserId: null, reasonCode: "IMPORTED", changedAt: deps.clock.now() });
      if (trash) {
        const batchId = trash.batchId && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(trash.batchId) ? trash.batchId : null;
        await tx
          .update(users)
          .set(
            tombstone
              ? { ...tombstoneColumns(deps.crypto, created.publicId, trash.purgedAt!), trashedAt: trash.trashedAt, trashBatchId: batchId, purgeStartedAt: trash.purgedAt! }
              : { status: "suspended", statusReasonCode: "IMPORTED_IN_TRASH", trashedAt: trash.trashedAt, trashedByUserId: null, trashBatchId: batchId, trashReason: cleanTrashReason(trash.reason) },
          )
          .where(eq(users.id, created.id));
      }
      await deps.audit.record(
        {
          category: "portable_transfer", eventName: "identity.customer.imported_pending", action: "import", outcome: "completed", resource: { type: "user", publicId: created.publicId },
          ...(trash ? { attributes: { trash_state: tombstone ? "tombstone" : "in_trash" } } : {}),
        },
        tx,
      );
      return { userId: created.id, publicId: created.publicId, customerRef: created.customerRef! };
    },

    /**
     * Live accounts only by default (a trashed account answers null like an unknown address). `includeTrashed`
     * (portable import collision planning only) also sees an account in the trash, which keeps its address
     * reserved, and reports `trashed: true`. Tombstones never match: their address is a placeholder.
     */
    async findUserIdByEmail(email: string, opts: { tx?: DbOrTx; includeTrashed?: boolean } = {}) {
      const row = await repo.byEmail(email, { ...(opts.tx ? { tx: opts.tx } : {}), ...(opts.includeTrashed ? { includeGone: true } : {}) });
      if (!row || row.purgedAt) return null;
      return { userId: row.id, publicId: row.publicId, role: row.role, status: row.status, trashed: row.trashedAt !== null };
    },

    /**
     * Increment 09 (portable export/import reconciliation; trusted, never on tRPC). UNGATED: sees trashed and
     * tombstoned rows. Lookup by internal id or public id. Never resolves by e-mail.
     */
    async portableCustomerRefInTx(tx: DbOrTx, key: { userId: number } | { publicId: string }) {
      const [row] = await tx
        .select({ id: users.id, publicId: users.publicId, role: users.role, trashedAt: users.trashedAt, purgeStartedAt: users.purgeStartedAt, purgedAt: users.purgedAt })
        .from(users)
        .where("userId" in key ? eq(users.id, key.userId) : eq(users.publicId, key.publicId))
        .limit(1);
      return row
        ? { userId: row.id, publicId: row.publicId, role: row.role, trashed: row.trashedAt !== null, trashedAt: row.trashedAt, purgeStartedAt: row.purgeStartedAt, purged: row.purgedAt !== null, purgedAt: row.purgedAt }
        : null;
    },

    /**
     * Increment 24 picker page (portable selection). Returns only what the picker table shows; the caller authorises
     * and audits. A page can be short when the raw-row budget is reached; `nextCursor` then continues the scan.
     */
    async portableSelectionCustomers(db: DbOrTx, filter: PortableCustomerFilter, page: { cursor?: string; limit: number }) {
      const limit = Math.min(Math.max(page.limit, 1), 50);
      const result = await scanCustomers(db, filter, { before: decodeCursor(page.cursor), want: limit + 1, rawBudget: PICKER_RAW_BUDGET });
      const kept = result.rows.slice(0, limit);
      const nextCursor =
        result.rows.length > limit ? encodeCursor(kept[kept.length - 1]!.id)
          : !result.exhausted && result.lastScannedId !== null ? encodeCursor(result.lastScannedId) : null;
      return {
        items: kept.map((row) => {
          const view = toView(deps.crypto, row);
          return { publicId: view.publicId, customerRef: view.customerRef, name: view.name, email: view.email, status: view.status, createdAt: view.createdAt };
        }),
        nextCursor,
      };
    },
    /**
     * Increment 24 (L5): the customers a filter matches inside the caller's snapshot, stopping at `stopAt`.
     * Refuses PORTABLE_SELECTION_TOO_BROAD when the raw-row budget runs out first. `rawBudget` is a test seam only:
     * production callers never pass it, and it can only lower the budget (`effectiveMatchRawBudget`, at most
     * MATCH_RAW_BUDGET = 20,000 rows).
     */
    async matchPortableCustomersInTx(db: DbOrTx, filter: PortableCustomerFilter, stopAt: number, rawBudget?: number) {
      const result = await scanCustomers(db, filter, { before: null, want: stopAt, rawBudget: effectiveMatchRawBudget(rawBudget) });
      if (result.budgetHit) {
        throw validation("PORTABLE_SELECTION_TOO_BROAD", "This search matches too broadly to count. Narrow the search and try again.");
      }
      return result.rows.map((row) => ({ userId: row.id, publicId: row.publicId }));
    },

    async portableCustomers(tx: DbOrTx, after: string | null, limit: number, publicIds?: readonly string[], opts: { includeTrashed?: boolean } = {}) {
      const bounded = Math.min(Math.max(limit, 1), 500);
      // Increment 09: live accounts only unless the export asks for trash state (then tombstones come too).
      // Increment 25 (B1 condition 2): a factory-reset placeholder is never exported, trash state or not.
      const conditions: SQL[] = [eq(users.role, "customer"), notFactoryResetTombstone()];
      if (!opts.includeTrashed) conditions.push(liveUserPredicate());
      if (after) conditions.push(gt(users.publicId, after));
      if (publicIds) {
        if (publicIds.length === 0) return [];
        conditions.push(inArray(users.publicId, [...publicIds].slice(0, 500)));
      }
      const rows = await tx.select().from(users).where(and(...conditions)).orderBy(asc(users.publicId)).limit(bounded);
      return rows.map((row) => {
        const view = toView(deps.crypto, row);
        // D1: stored parts only (null while not stored; derived parts are never exported).
        const stored = view.namePartsStored === true;
        return {
          userId: row.id,
          publicId: view.publicId, email: view.email, name: view.name, customerRef: view.customerRef, createdAt: view.createdAt,
          firstName: stored ? (view.firstName ?? null) : null, lastName: stored ? (view.lastName ?? null) : null, preferredName: stored ? (view.preferredName ?? null) : null,
          /** Increment 17: the EFFECTIVE method (never more permissive than what the account may use). */
          mfaMethod: mfaStateOf(row).effective,
          trash:
            row.trashedAt || row.purgedAt
              ? { trashedAt: (row.trashedAt ?? row.purgedAt)!, batchId: row.trashBatchId ?? null, reason: row.trashReason ?? null, purgeStartedAt: row.purgeStartedAt ?? null, purgedAt: row.purgedAt ?? null }
              : null,
        };
      });
    },
  };
}
export type AdminService = ReturnType<typeof createAdminService>;
