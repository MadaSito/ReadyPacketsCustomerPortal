/**
 * Increment 21 (R24): input schemas and pure helpers for "Add policies from files".
 *
 * The browser converts each file (docx/md/pdf/txt) with the existing `docconvert` worker and sends
 * only the sanitised text. The server never parses zip, docx or pdf content. Everything here is
 * pure so the preview and the commit recompute exactly the same result from the same input.
 */
import { z } from "zod";
import { POLICY_CONTENT_FORMATS, type PolicyContentFormat } from "./schema.js";
import { createPolicyDocumentSchema, hashPolicyContent, normalizePolicyBody, sha256HexSchema } from "./domain.js";

export const BULK_POLICY_MAX_FILES = 50;
/** Batch total of the submitted (pre-normalisation) bodies, in UTF-8 bytes. */
export const BULK_POLICY_MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const MAX_FILE_NAME_LENGTH = 255;
const SLUG_MAX = 64;
const TITLE_MIN = 2;
const TITLE_MAX = 160;

/**
 * C0 and C1 controls (\p{Cc}), every format character (\p{Cf}: bidi marks and embeddings such as U+061C,
 * U+200E/F, U+202A-202E, U+2066-2069, plus zero-width and invisible characters U+200B-200D, U+2060-2064,
 * U+180E, U+FEFF, U+FFF9-FFFB and the tag characters), and the line/paragraph separators U+2028/U+2029.
 */
const FORBIDDEN_LABEL_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function hasForbiddenLabelChars(value: string): boolean {
  return FORBIDDEN_LABEL_CHARS.test(value);
}

const fileSchema = z.strictObject({
  fileName: z
    .string()
    .min(1)
    .max(MAX_FILE_NAME_LENGTH)
    .refine((s) => !hasForbiddenLabelChars(s), "File name contains characters that are not allowed."),
  contentFormat: z.enum(POLICY_CONTENT_FORMATS).default("safe_markdown"),
  /** Raw converted text. Validated per file (not here) so one bad file is reported, not a 400 for the batch. */
  bodyText: z.string().max(BULK_POLICY_MAX_TOTAL_BYTES),
});

const filesSchema = z
  .array(fileSchema)
  .min(1)
  .max(BULK_POLICY_MAX_FILES)
  .superRefine((files, ctx) => {
    let total = 0;
    for (const f of files) total += Buffer.byteLength(f.bodyText, "utf8");
    if (total > BULK_POLICY_MAX_TOTAL_BYTES) {
      ctx.addIssue({ code: "custom", message: "The selected files are larger than 3 MB in total." });
    }
  });

export const bulkPolicyPreviewSchema = z.strictObject({ files: filesSchema });

export const BULK_POLICY_ACTIONS = ["create", "new_version", "skip"] as const;
export type BulkPolicyAction = (typeof BULK_POLICY_ACTIONS)[number];

export const bulkPolicyCreateSchema = z.strictObject({
  files: filesSchema,
  /** The admin's per-file choices from the preview, keyed by file index plus content SHA-256. */
  choices: z
    .array(
      z.strictObject({
        index: z.number().int().min(0).max(BULK_POLICY_MAX_FILES - 1),
        sha256: sha256HexSchema,
        action: z.enum(BULK_POLICY_ACTIONS),
      }),
    )
    .max(BULK_POLICY_MAX_FILES),
});

export type BulkPolicyPreviewInput = z.input<typeof bulkPolicyPreviewSchema>;
export type BulkPolicyCreateInput = z.input<typeof bulkPolicyCreateSchema>;

const bodySchema = createPolicyDocumentSchema.shape.bodyText;
const titleSchema = createPolicyDocumentSchema.shape.title;

export type BulkFileIssue =
  | "BODY_INVALID"
  | "TITLE_INVALID"
  | "TITLE_INVALID_CHARACTERS";

export interface AnalyzedBulkFile {
  index: number;
  fileName: string;
  contentFormat: PolicyContentFormat;
  /** Normalised body (BOM removed, NFC, LF, trimmed) or null when the body failed the body schema. */
  normalizedBody: string | null;
  /** SHA-256 of the normalised body (or of the raw body when it is invalid), the preview key. */
  sha256: string;
  title: string;
  baseSlug: string;
  issues: BulkFileIssue[];
}

/** Removes a single leading UTF-8 BOM before `normalizePolicyBody`. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function fileNameStem(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return stem.replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
}

/** The first `# ` heading, otherwise the file name without its extension. */
export function deriveTitle(normalizedBody: string, fileName: string): string {
  const match = /^# +(.+)$/m.exec(normalizedBody);
  const heading = match?.[1]?.replace(/#+\s*$/, "").trim();
  return (heading && heading.length > 0 ? heading : fileNameStem(fileName)).normalize("NFC").trim();
}

/** Lowercase ASCII slug following `slugSchema` (2..64, `a-z0-9` and single hyphens). */
export function slugifyTitle(title: string, maxLength = SLUG_MAX): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = ascii.slice(0, maxLength).replace(/-+$/g, "");
  return cut.length >= 2 ? cut : "policy";
}

/** `base`, `base-2`, `base-3`, ... kept within 64 characters. */
export function slugWithSuffix(base: string, n: number): string {
  if (n <= 1) return base;
  const suffix = `-${n}`;
  return `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

export function analyzeBulkFile(
  index: number,
  file: { fileName: string; contentFormat: PolicyContentFormat; bodyText: string },
): AnalyzedBulkFile {
  const issues: BulkFileIssue[] = [];
  const debommed = stripBom(file.bodyText);
  const parsedBody = bodySchema.safeParse(debommed);
  const normalizedBody = parsedBody.success ? parsedBody.data : null;
  if (!parsedBody.success) issues.push("BODY_INVALID");
  const sha256 = hashPolicyContent(normalizedBody ?? normalizePolicyBody(debommed));

  const rawTitle = deriveTitle(normalizedBody ?? normalizePolicyBody(debommed), file.fileName);
  let title = rawTitle;
  if (hasForbiddenLabelChars(rawTitle)) {
    issues.push("TITLE_INVALID_CHARACTERS");
  } else {
    const t = titleSchema.safeParse(rawTitle);
    if (!t.success || rawTitle.length < TITLE_MIN || rawTitle.length > TITLE_MAX) {
      issues.push("TITLE_INVALID");
    } else {
      title = t.data;
    }
  }
  if (issues.includes("TITLE_INVALID_CHARACTERS")) title = "";
  const baseSlug = slugifyTitle(title || fileNameStem(file.fileName));
  return {
    index,
    fileName: file.fileName,
    contentFormat: file.contentFormat,
    normalizedBody,
    sha256,
    title,
    baseSlug: hasForbiddenLabelChars(baseSlug) ? "policy" : baseSlug,
    issues,
  };
}
