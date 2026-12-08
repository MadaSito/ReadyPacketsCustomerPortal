/**
 * Increment 16: generated customer IDs (pure; shared by the server and the client).
 *
 * Shape: `RPCUS-` + NAME7 + `-` + RAND8, 22 characters, e.g. `RPCUS-JOHSMIT-F8DU0JR2` for John Smithsonville.
 * - NAME7 = first 3 folded characters of the first name + first 4 of the last name, each padded on the right with `X`.
 * - RAND8 = 8 characters 0-9 A-Z from a cryptographic random source (generated on the server only).
 *
 * The ID contains letters from the customer's name, so it is NOT free of personal data. It is frozen once assigned:
 * a later name change never changes it. Manually typed IDs keep the free-form 3-32 rule and are not forced into
 * this shape.
 */

export const CUSTOMER_REF_PREFIX = "RPCUS-";
/** A generated customer ID (manually typed IDs may have other shapes). */
export const GENERATED_CUSTOMER_REF_PATTERN = /^RPCUS-[A-Z0-9]{7}-[A-Z0-9]{8}$/;
export const CUSTOMER_REF_RANDOM_LENGTH = 8;
export const CUSTOMER_REF_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/**
 * Folding: NFKD, strip combining marks, upper-case, keep A-Z and 0-9 only. Non-Latin letters, punctuation and
 * emoji fold to nothing. Must stay identical to `foldReferencePart` in server/modules/orders/references.ts
 * (parity test in server/modules/identity/pure.test.ts).
 */
export function foldCustomerRefPart(raw: string | null | undefined): string {
  return (raw ?? "")
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
}

function head(raw: string | null | undefined, length: number): string {
  return foldCustomerRefPart(raw).slice(0, length).padEnd(length, "X");
}

/** NAME7: first 3 of the folded first name + first 4 of the folded last name (`X` padding; worst case `XXXXXXX`). */
export function customerRefNamePart(parts: { firstName?: string | null; lastName?: string | null }): string {
  return `${head(parts.firstName, 3)}${head(parts.lastName, 4)}`;
}

/** Assembles a generated ID from the name parts and an already generated random part (8 × 0-9 A-Z). */
export function buildCustomerRef(parts: { firstName?: string | null; lastName?: string | null }, random: string): string {
  if (random.length !== CUSTOMER_REF_RANDOM_LENGTH || /[^0-9A-Z]/.test(random)) throw new Error("customerRef: invalid random part");
  return `${CUSTOMER_REF_PREFIX}${customerRefNamePart(parts)}-${random}`;
}
