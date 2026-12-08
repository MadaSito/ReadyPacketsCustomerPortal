/**
 * User repository + decrypted server-side view. Internal to the identity module.
 */
import { and, count, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { ModuleDeps } from "../../container.js";
import type { DbOrTx, FieldCrypto, Tx } from "../../core/types.js";
import { conflict } from "../../core/errors.js";
import { randomBytes } from "node:crypto";
import { CUSTOMER_REF_ALPHABET, CUSTOMER_REF_RANDOM_LENGTH, buildCustomerRef } from "../../../shared/customerRef.js";
import type { AuthMethod, UserRole } from "../../../shared/domain.js";
import { deriveNameParts, fullNameOf, greetingNameOf, namePrefixes, normalizeEmail, type NameParts } from "./normalize.js";
import { customerRefHistory, customerRefReservations, users, type UserRow, type UserStatus } from "./schema.js";
import { liveUserPredicate } from "./live.js";

export interface UserView {
  id: number;
  publicId: string;
  role: UserRole;
  status: UserStatus;
  email: string;
  /** Full display name ("<First> <Last>" for accounts with stored parts). Legal / billing / invoice contexts. */
  name: string;
  /**
   * Increment 08 (D1). Always set by identity (optional only so other modules' hand-built fixtures stay valid).
   * Derived lazily from `name` while the parts are not stored yet (`namePartsStored` false).
   */
  firstName?: string;
  lastName?: string;
  preferredName?: string | null;
  /** Preferred name, else first name (greetings and mail salutations). */
  greetingName?: string;
  namePartsStored?: boolean;
  customerRef: string | null;
  emailVerified: boolean;
  authSource: AuthMethod;
  mustChangePassword: boolean;
  hasPassword: boolean;
  createdAt: Date;
  version: number;
}

export const emailAad = (publicId: string) => `users.email:${publicId}`;
export const nameAad = (publicId: string) => `users.name:${publicId}`;
export const firstNameAad = (publicId: string) => `users.first_name:${publicId}`;
export const lastNameAad = (publicId: string) => `users.last_name:${publicId}`;
export const preferredNameAad = (publicId: string) => `users.preferred_name:${publicId}`;

export function emailIndexOf(crypto: FieldCrypto, email: string): string {
  return crypto.blindIndex(normalizeEmail(email), "users.email");
}

export function namePrefixIndex(crypto: FieldCrypto, prefix: string): string {
  return crypto.blindIndex(prefix, "users.name_prefix");
}

/** Encrypted name columns + search indexes for a (publicId, name). */
export function nameColumns(crypto: FieldCrypto, publicId: string, name: string) {
  const prefixes = namePrefixes(name);
  return {
    nameEnc: crypto.encrypt(name, nameAad(publicId)),
    nameFirstPrefixIndex: prefixes.first ? namePrefixIndex(crypto, prefixes.first) : null,
    nameLastPrefixIndex: prefixes.last ? namePrefixIndex(crypto, prefixes.last) : null,
  };
}

/** name_enc ("<First> <Last>") + search indexes + the encrypted parts (increment 08). */
export function namePartColumns(crypto: FieldCrypto, publicId: string, parts: NameParts) {
  return {
    ...nameColumns(crypto, publicId, fullNameOf(parts)),
    firstNameEnc: crypto.encrypt(parts.firstName, firstNameAad(publicId)),
    lastNameEnc: crypto.encrypt(parts.lastName, lastNameAad(publicId)),
    preferredNameEnc: parts.preferredName ? crypto.encrypt(parts.preferredName, preferredNameAad(publicId)) : null,
  };
}

/** Stored parts, or the lazy derivation from name_enc for accounts from before increment 08. */
export function namePartsOf(crypto: FieldCrypto, row: Pick<UserRow, "publicId" | "nameEnc" | "firstNameEnc" | "lastNameEnc" | "preferredNameEnc">): NameParts & { stored: boolean; name: string } {
  const name = crypto.decrypt(row.nameEnc, nameAad(row.publicId));
  if (row.firstNameEnc === null || row.lastNameEnc === null) return { ...deriveNameParts(name), stored: false, name };
  return {
    firstName: crypto.decrypt(row.firstNameEnc, firstNameAad(row.publicId)),
    lastName: crypto.decrypt(row.lastNameEnc, lastNameAad(row.publicId)),
    preferredName: row.preferredNameEnc ? crypto.decrypt(row.preferredNameEnc, preferredNameAad(row.publicId)) : null,
    stored: true,
    name,
  };
}

export function emailColumns(crypto: FieldCrypto, publicId: string, email: string) {
  const normalized = normalizeEmail(email);
  return { emailEnc: crypto.encrypt(normalized, emailAad(publicId)), emailIndex: emailIndexOf(crypto, normalized) };
}

export function toView(crypto: FieldCrypto, row: UserRow): UserView {
  const parts = namePartsOf(crypto, row);
  return {
    id: row.id,
    publicId: row.publicId,
    role: row.role,
    status: row.status,
    email: crypto.decrypt(row.emailEnc, emailAad(row.publicId)),
    name: parts.name,
    firstName: parts.firstName,
    lastName: parts.lastName,
    preferredName: parts.preferredName,
    greetingName: greetingNameOf(parts, parts.name),
    namePartsStored: parts.stored,
    customerRef: row.customerRef ?? null,
    emailVerified: row.emailVerifiedAt !== null,
    authSource: row.authSource,
    mustChangePassword: row.mustChangePassword,
    hasPassword: row.passwordHash !== null,
    createdAt: row.createdAt,
    version: row.version,
  };
}

export const MAX_BATCH_USERS = 500;

export interface LoadOptions {
  tx?: DbOrTx;
  forUpdate?: boolean;
  /**
   * Increment 09 (D2): by default a trashed or tombstoned account is invisible (answers null, exactly like a row that
   * never existed). Only the trash paths and the e-mail reservation checks pass `includeGone: true`.
   */
  includeGone?: boolean;
}

export function createUserRepo(deps: ModuleDeps) {
  const db = (tx?: DbOrTx) => tx ?? deps.db;
  async function one(where: SQL, options: LoadOptions = {}): Promise<UserRow | null> {
    if (options.forUpdate && !options.tx) throw new Error("forUpdate requires a transaction");
    const query = db(options.tx)
      .select()
      .from(users)
      .where(options.includeGone ? where : and(where, liveUserPredicate()))
      .limit(1);
    const rows = options.forUpdate ? await query.for("update") : await query;
    return rows[0] ?? null;
  }
  return {
    byId: (id: number, options?: LoadOptions) => one(eq(users.id, id), options),
    byPublicId: (publicId: string, options?: LoadOptions) => one(eq(users.publicId, publicId), options),
    byEmail: (email: string, options?: LoadOptions) => one(eq(users.emailIndex, emailIndexOf(deps.crypto, email)), options),
    /** One IN query for up to MAX_BATCH_USERS distinct ids (callers resolve a page of rows without N+1). Live rows only. */
    async byIds(ids: readonly number[], options: { tx?: DbOrTx } = {}): Promise<UserRow[]> {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return [];
      if (unique.length > MAX_BATCH_USERS) throw new Error(`byIds accepts at most ${MAX_BATCH_USERS} ids`);
      return db(options.tx).select().from(users).where(and(inArray(users.id, unique), liveUserPredicate()));
    },

    async countActiveAdmins(tx: Tx, excludeUserId?: number): Promise<number> {
      const rows = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, "admin"), eq(users.status, "active")))
        .for("update");
      return rows.filter((row) => row.id !== excludeUserId).length;
    },

    async hasActiveAdministrator(): Promise<boolean> {
      const [row] = await deps.db
        .select({ n: count() })
        .from(users)
        .where(and(eq(users.role, "admin"), eq(users.status, "active")));
      return (row?.n ?? 0) > 0;
    },

    /** True when the reference is neither current nor retired anywhere, and was not held by an erased customer. */
    async isCustomerRefAvailable(reference: string, tx?: DbOrTx): Promise<boolean> {
      const [reserved] = await db(tx)
        .select({ id: customerRefReservations.id })
        .from(customerRefReservations)
        .where(inArray(customerRefReservations.reference, [reference, customerRefErasureToken(deps.crypto, reference)]))
        .limit(1);
      if (reserved) return false;
      const [current] = await db(tx).select({ id: users.id }).from(users).where(eq(users.customerRef, reference)).limit(1);
      return !current;
    },

    /** Claims a reference for a user (permanent reservation row). Throws CONFLICT REFERENCE_IN_USE. */
    async reserveRef(tx: Tx, reference: string, userId: number): Promise<void> {
      try {
        await tx.insert(customerRefReservations).values({ reference, userId });
      } catch (error) {
        if (isDuplicate(error)) throw conflict("REFERENCE_IN_USE", "That customer reference is already in use or reserved.");
        throw error;
      }
      // An erased customer's ID is kept only as its erasure token. Checked AFTER the insert with a locking read, so a
      // purge that tokenised the plaintext row while we waited on its unique key is seen (latest committed row).
      const [erased] = await tx
        .select({ id: customerRefReservations.id })
        .from(customerRefReservations)
        .where(eq(customerRefReservations.reference, customerRefErasureToken(deps.crypto, reference)))
        .limit(1)
        .for("share");
      if (erased) {
        await tx.delete(customerRefReservations).where(and(eq(customerRefReservations.reference, reference), eq(customerRefReservations.userId, userId)));
        throw conflict("REFERENCE_IN_USE", "That customer reference is already in use or reserved.");
      }
    },

    async retireRef(tx: Tx, reference: string, now: Date): Promise<void> {
      await tx
        .update(customerRefReservations)
        .set({ retiredAt: now })
        .where(and(eq(customerRefReservations.reference, reference), isNull(customerRefReservations.retiredAt)));
    },
  };
}
export type UserRepo = ReturnType<typeof createUserRepo>;

/**
 * Erasure tokens (increment 16, purge). A customer ID contains letters from the name, so a purged customer's ID must
 * not stay in plaintext, yet it must never be issued again. The purge replaces every stored copy with
 * `erased:` + 25 lowercase base32 characters (125 bits) of the installation pseudonym HMAC, purpose
 * `identity.customer_ref.erased` (domain separated). The pseudonym root lives for the lifetime of the installation
 * and is independent of data-key and blind-index rotations (as protection/signInBans.ts), so a token keeps matching
 * after any index-key rotation; tokens cannot be re-keyed from stored data. Keyed and one-way: without the key a
 * token cannot be tested against guesses. 32 characters, fits varchar(32). The `:` and lower case can never match
 * CUSTOMER_REF_PATTERN or an upper-cased typed ID, so a token is never mistaken for a customer ID.
 */
export const CUSTOMER_REF_ERASED_PREFIX = "erased:";
const CUSTOMER_REF_ERASED_PURPOSE = "identity.customer_ref.erased";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function erasureTokenFromMac(hex: string): string {
  const bits = [...hex.slice(0, 32)].map((c) => parseInt(c, 16).toString(2).padStart(4, "0")).join("");
  let out = CUSTOMER_REF_ERASED_PREFIX;
  for (let i = 0; i < 125; i += 5) out += BASE32[parseInt(bits.slice(i, i + 5), 2)]!;
  return out;
}

/** The erasure token of a customer ID (case-insensitive input). Stable for the lifetime of the installation. */
export function customerRefErasureToken(crypto: FieldCrypto, reference: string): string {
  return erasureTokenFromMac(crypto.pseudonym(reference.trim().toUpperCase(), CUSTOMER_REF_ERASED_PURPOSE));
}
export function isCustomerRefErasureToken(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(CUSTOMER_REF_ERASED_PREFIX);
}

/**
 * Purge step (call inside the purge transaction, before or with the tombstone): replaces this user's customer IDs in
 * customer_ref_reservations (also marked retired) and customer_ref_history (previous and new) with erasure tokens, and
 * sets users.customer_ref to NULL. Idempotent (tokens are left as they are). Returns counts only; never logs values.
 */
export async function eraseCustomerRefsInTx(crypto: FieldCrypto, tx: Tx, userId: number, now: Date): Promise<{ reservations: number; history: number; current: number }> {
  const tokenOf = (value: string | null) => (value === null || isCustomerRefErasureToken(value) ? value : customerRefErasureToken(crypto, value));
  let reservations = 0;
  const reserved = await tx.select().from(customerRefReservations).where(eq(customerRefReservations.userId, userId)).for("update");
  for (const row of reserved) {
    if (isCustomerRefErasureToken(row.reference)) continue;
    await tx
      .update(customerRefReservations)
      .set({ reference: tokenOf(row.reference)!, retiredAt: row.retiredAt ?? now })
      .where(eq(customerRefReservations.id, row.id));
    reservations += 1;
  }
  let history = 0;
  const changes = await tx.select().from(customerRefHistory).where(eq(customerRefHistory.userId, userId)).for("update");
  for (const row of changes) {
    const previousReference = tokenOf(row.previousReference ?? null);
    const newReference = tokenOf(row.newReference)!;
    if (previousReference === (row.previousReference ?? null) && newReference === row.newReference) continue;
    await tx.update(customerRefHistory).set({ previousReference, newReference }).where(eq(customerRefHistory.id, row.id));
    history += 1;
  }
  // users.customer_ref becomes NULL (readers show "Deleted account" / "No customer ID"); the token lives on in the
  // reservation table, inserted here if the current ID somehow had no reservation row (old seeds), so it is never reissued.
  const [user] = await tx.select({ customerRef: users.customerRef }).from(users).where(eq(users.id, userId)).for("update");
  let current = 0;
  if (user?.customerRef) {
    if (!isCustomerRefErasureToken(user.customerRef)) {
      const token = tokenOf(user.customerRef)!;
      const [held] = await tx.select({ id: customerRefReservations.id }).from(customerRefReservations).where(eq(customerRefReservations.reference, token)).limit(1).for("update");
      if (!held) {
        await tx.insert(customerRefReservations).values({ reference: token, userId, retiredAt: now });
        reservations += 1;
      }
    }
    await tx.update(users).set({ customerRef: null }).where(eq(users.id, userId));
    current = 1;
  }
  return { reservations, history, current };
}

/** Largest multiple of 36 that fits in a byte; bytes at or above it are discarded so every character is equally likely. */
const REF_REJECT_FROM = 252;

export { CUSTOMER_REF_PREFIX, GENERATED_CUSTOMER_REF_PATTERN, customerRefNamePart, foldCustomerRefPart } from "../../../shared/customerRef.js";

/** RAND8: 8 characters 0-9 A-Z from the OS cryptographic random source, rejection sampled (no modulo bias). */
export function customerRefRandomPart(): string {
  let out = "";
  while (out.length < CUSTOMER_REF_RANDOM_LENGTH) {
    for (const byte of randomBytes(16)) {
      if (byte >= REF_REJECT_FROM) continue;
      out += CUSTOMER_REF_ALPHABET[byte % 36]!;
      if (out.length === CUSTOMER_REF_RANDOM_LENGTH) break;
    }
  }
  return out;
}

/**
 * Increment 16: generated customer IDs are `RPCUS-` + NAME7 + `-` + RAND8 (22 characters), e.g.
 * `RPCUS-JOHSMIT-F8DU0JR2` for John Smithsonville (see shared/customerRef.ts).
 * - NAME7 is first 3 + first 4 folded characters of the first and last name, so the ID contains letters from the
 *   customer's name and is NOT free of personal data. Treat it like a name in logs: callers never log name values,
 *   and the ID is frozen once assigned (a later rename never changes it).
 * - RAND8 is 36^8 (about 2.8e12 values, ~41.4 bits) from the OS cryptographic random source with rejection sampling;
 *   it is not derived from a counter, a timestamp or the account. Uniqueness of the whole ID is enforced by the
 *   reservation table; the caller retries on a collision.
 */
export function generateCustomerRef(parts: { firstName?: string | null; lastName?: string | null }): string {
  return buildCustomerRef(parts, customerRefRandomPart());
}

export function isDuplicate(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown; errno?: unknown }).code;
    if (code === "ER_DUP_ENTRY" || (current as { errno?: unknown }).errno === 1062) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
