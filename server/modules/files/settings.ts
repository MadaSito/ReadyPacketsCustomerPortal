import { z } from "zod";
import { defineSetting } from "../platform/settingsRegistry.js";
import {
  allowedExtensions,
  CUSTOM_EXTENSION_PATTERN,
  isBuiltInExtension,
  isDeniedCustomExtension,
  MAX_CUSTOM_EXTENSIONS,
} from "./classification.js";

export const hardMaxFileBytes = 100 * 1024 * 1024;
export const hardMaxRequestBytes = 256 * 1024 * 1024;
export const hardMaxFiles = 12;

export const customExtensionSchema = z.string()
  .regex(CUSTOM_EXTENSION_PATTERN, "Use 1 to 16 lowercase letters or digits without a leading dot.")
  .refine((ext) => !isBuiltInExtension(ext), "Built-in formats are managed with the format checkboxes above.")
  .refine((ext) => !isDeniedCustomExtension(ext), "Executable, script, macro, and active markup extensions are blocked by server policy.");

export const fileRulesSchema = z.strictObject({
  extensions: z.array(z.enum(allowedExtensions)).max(allowedExtensions.length)
    .refine((items) => new Set(items).size === items.length, "Choose each extension only once."),
  customExtensions: z.array(customExtensionSchema).max(MAX_CUSTOM_EXTENSIONS, `You can add at most ${MAX_CUSTOM_EXTENSIONS} custom extensions.`)
    .refine((items) => new Set(items).size === items.length, "List each custom extension only once.")
    .default([]),
  maxFileBytes: z.number().int().min(1024).max(hardMaxFileBytes),
  maxRequestBytes: z.number().int().min(4096).max(hardMaxRequestBytes),
  maxFiles: z.number().int().min(1).max(hardMaxFiles),
  retentionDays: z.number().int().min(1).max(90),
}).refine((value) => value.maxFileBytes + 1024 <= value.maxRequestBytes, "The request limit must exceed the file limit.");
export type FileRules = z.output<typeof fileRulesSchema>;

export const fileRulesSetting = defineSetting<FileRules>({
  key: "files.type_rules",
  owner: "files",
  group: "files",
  label: "Private file admission",
  description: "Enable approved extensions and limit multipart and retention resources.",
  schema: fileRulesSchema,
  default: {
    extensions: [...allowedExtensions],
    customExtensions: [],
    maxFileBytes: 25 * 1024 * 1024,
    maxRequestBytes: 52 * 1024 * 1024,
    maxFiles: 8,
    retentionDays: 30,
  },
  sensitivity: "internal",
});

const audioDefaults = { enabled: true, maxMinutes: 30, bitrateKbps: 128, keepOriginal: true } as const;
export const audioRulesSchema = z.strictObject({
  enabled: z.boolean().default(audioDefaults.enabled),
  maxMinutes: z.number().int().min(1).max(120).default(audioDefaults.maxMinutes),
  bitrateKbps: z.number().int().min(24).max(256).default(audioDefaults.bitrateKbps),
  keepOriginal: z.literal(true).default(audioDefaults.keepOriginal),
});
export type AudioRules = z.output<typeof audioRulesSchema>;
export const audioRulesSetting = defineSetting<AudioRules>({
  key: "files.audio_conversion",
  owner: "files",
  group: "files",
  label: "Order audio recording and conversion",
  description: "Enable microphone recording and local re-encoding to WebM/Opus. The original is always retained.",
  schema: audioRulesSchema,
  default: audioDefaults,
  sensitivity: "internal",
  managedBy: { href: "/admin/files", label: "File administration" },
  ownerHook: true,
});

export const documentEditingRulesSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxBytes: z.number().int().min(1024).max(10 * 1024 * 1024).default(10 * 1024 * 1024),
});
export type DocumentEditingRules = z.output<typeof documentEditingRulesSchema>;
export const documentEditingSetting = defineSetting<DocumentEditingRules>({
  key: "files.document_editing",
  owner: "files",
  group: "files",
  label: "Edit Word documents on orders",
  description: "Allow authorised users to replace an order Word document with a new version. The original remains available.",
  schema: documentEditingRulesSchema,
  default: { enabled: true, maxBytes: 10 * 1024 * 1024 },
  sensitivity: "internal",
  managedBy: { href: "/admin/files", label: "File administration" },
  ownerHook: true,
});

export const slotKeySchema = z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/u);
export const transcriptSchema = z.string().trim().max(4000).refine((value) => !/\p{Cc}/u.test(value.replace(/[\r\n\t]/gu, "")));
