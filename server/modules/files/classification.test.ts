import { describe, expect, it } from "vitest";
import {
  acceptsDeclaredType,
  ARCHIVE_EXTENSIONS,
  classifyFile,
  classifyOpaqueDocument,
  DENIED_CUSTOM_EXTENSIONS,
  docxMime,
  hasDangerousOpaqueContent,
  isBuiltInExtension,
  isDeniedCustomExtension,
  MAX_CUSTOM_EXTENSIONS,
  sanitizeDisplayName,
} from "./classification.js";
import { exampleDocx, exampleMp4, exampleOgg, examplePdf, exampleWav, exampleWebm } from "./fixtures.test-support.js";
import { audioRulesSchema, audioRulesSetting, fileRulesSchema, fileRulesSetting } from "./settings.js";

const classify = (value: Buffer) => classifyFile(async (offset, length) => value.subarray(offset, offset + length), value.length);
const classifyOpaque = (value: Buffer, ext: string) =>
  classifyOpaqueDocument(async (offset, length) => value.subarray(offset, offset + length), value.length, ext);

describe("canonical file admission", () => {
  it.each([
    [exampleWebm("audio", true), "webm", "audio/webm"],
    [exampleWebm("audio", "unknown_clusters"), "webm", "audio/webm"],
    [exampleWebm("video"), "webm", "video/webm"],
    [exampleMp4("audio"), "m4a", "audio/mp4"],
    [exampleMp4("audio", "isom"), "m4a", "audio/mp4"],
    [exampleMp4("video"), "mp4", "video/mp4"],
    [exampleMp4("both"), "mp4", "video/mp4"],
    [exampleOgg("audio"), "ogg", "audio/ogg"],
    [exampleOgg("video"), "ogg", "video/ogg"],
    [exampleWav(), "wav", "audio/wav"],
    [examplePdf(), "pdf", "application/pdf"],
    [exampleDocx(), "docx", docxMime],
  ])("selects the canonical extension and MIME from synthesized track signatures", async (bytes, extension, mime) => {
    await expect(classify(bytes)).resolves.toEqual({ extension, mime });
  });

  it.each([
    Buffer.alloc(0),
    Buffer.from("ordinary text cannot bypass the signature checks"),
    Buffer.from("<html><p>Not an approved format</p></html>"),
    Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
    Buffer.from("MZsynthetic non-document bytes"),
    Buffer.from("\x1a\x45\xdf\xa3WebM signature without structure", "latin1"),
    exampleMp4("video", "M4A "),
    exampleOgg("audio", false),
    examplePdf("/OpenAction 2 0 R"),
    examplePdf("/J#61vaScript 2 0 R"),
    Buffer.concat([examplePdf(), Buffer.from("unframed additional bytes")]),
    Buffer.concat([exampleWebm("audio", true), Buffer.from("unframed additional bytes")]),
    Buffer.concat([exampleMp4("video"), Buffer.from("unframed additional bytes")]),
    Buffer.concat([exampleOgg("video"), Buffer.from("unframed additional bytes")]),
    exampleDocx("Synthetic Word document", "word/vbaProject.bin"),
    exampleDocx("Synthetic Word document", "../document.xml"),
    Buffer.concat([exampleDocx(), Buffer.from("unframed additional bytes")]),
  ])("refuses unsafe formats, inconsistent structure and trailing unframed content", async (bytes) => {
    await expect(classify(bytes)).resolves.toBeNull();
  });

  it("accepts only known legacy declaration aliases after actual classification", () => {
    expect(acceptsDeclaredType({ extension: "webm", mime: "audio/webm" }, "video/webm")).toBe(true);
    expect(acceptsDeclaredType({ extension: "m4a", mime: "audio/mp4" }, "video/mp4")).toBe(false);
    expect(acceptsDeclaredType({ extension: "ogg", mime: "audio/ogg" }, "application/ogg")).toBe(true);
    expect(acceptsDeclaredType({ extension: "pdf", mime: "application/pdf" }, "text/html")).toBe(false);
  });

  it("normalizes display filenames and strips delimiter and control characters", () => {
    expect(sanitizeDisplayName(" ..Résumé\r\n//\\\"\u202e.pdf.. ")).toBe("Résumé_______.pdf");
    expect(() => sanitizeDisplayName("name with no extension")).toThrow();
  });

  it("preserves explicitly stored old audio rules and applies the bounded defaults to unset fields", () => {
    const prior = { enabled: false, keepOriginal: true, bitrateKbps: 48, maxMinutes: 5 };
    expect(audioRulesSchema.parse(prior)).toEqual(prior);
    expect(audioRulesSchema.parse({})).toEqual({ enabled: true, keepOriginal: true, bitrateKbps: 128, maxMinutes: 30 });
    expect(audioRulesSchema.parse(audioRulesSetting.default)).toEqual(audioRulesSchema.parse({}));
    expect(audioRulesSchema.safeParse({ maxMinutes: 120, bitrateKbps: 256 }).success).toBe(true);
    expect(audioRulesSchema.safeParse({ maxMinutes: 121 }).success).toBe(false);
    expect(audioRulesSchema.safeParse({ bitrateKbps: 257 }).success).toBe(false);
  });
});

describe("custom document extensions and opaque content guard (R6)", () => {
  it("enforces the 200-extension cap, lowercase alphanumeric pattern, built-in separation, and non-removable deny list", () => {
    expect(MAX_CUSTOM_EXTENSIONS).toBe(200);
    expect(isBuiltInExtension("pdf")).toBe(true);
    expect(isBuiltInExtension("csv")).toBe(false);
    for (const denied of ["exe", "dll", "sh", "ps1", "js", "mjs", "html", "svg", "xml", "php", "docm", "xlsm", "iso", "dmg"]) {
      expect(isDeniedCustomExtension(denied)).toBe(true);
      expect(DENIED_CUSTOM_EXTENSIONS.has(denied)).toBe(true);
    }
    expect(ARCHIVE_EXTENSIONS.has("zip")).toBe(true);
    expect(ARCHIVE_EXTENSIONS.has("tar")).toBe(true);
    expect(ARCHIVE_EXTENSIONS.has("cab")).toBe(false);

    // Backwards-compatible default when customExtensions is omitted from stored JSON
    const parsedLegacy = fileRulesSchema.parse({
      extensions: ["pdf"],
      maxFileBytes: 5 * 1024 * 1024,
      maxRequestBytes: 10 * 1024 * 1024,
      maxFiles: 4,
      retentionDays: 30,
    });
    expect(parsedLegacy.customExtensions).toEqual([]);

    const valid200 = Array.from({ length: 200 }, (_, i) => `ext${i}`);
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: valid200 }).success).toBe(true);
    const overCap = [...valid200, "ext200"];
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: overCap }).success).toBe(false);

    for (const denied of [
      "exe", "svg", "html", "docm", "cab", "msix", "msixbundle", "appx", "appinstaller", "msu",
      "sct", "ade", "accde", "applescript", "ko", "kext", "website", "xll", "xla", "onepkg",
      "ashx", "asmx", "rdp", "vsix", "crx", "xpi", "xbap", "inetloc", "webloc", "shb", "shs", "vb", "ws", "prg",
    ]) {
      expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: [denied] }).success, denied).toBe(false);
    }
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: ["pdf"] }).success).toBe(false);
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: [".csv"] }).success).toBe(false);
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: ["CSV"] }).success).toBe(false);
    expect(fileRulesSchema.safeParse({ ...fileRulesSetting.default, customExtensions: ["csv", "csv"] }).success).toBe(false);
  });

  it("classifies safe custom documents as application/octet-stream opaque documents, including quoted markup and e-mail HTML parts after headers", async () => {
    const csv = Buffer.from("name,reference\nZeus Greene,RPCUS-ZEUGREE-A1B2C3D4\n");
    await expect(classifyOpaque(csv, "csv")).resolves.toEqual({
      extension: "csv",
      mime: "application/octet-stream",
      opaqueDocument: true,
    });
    const dwg = Buffer.from("AC1032\x00\x00\x01\x02synthetic cad bytes", "latin1");
    await expect(classifyOpaque(dwg, "dwg")).resolves.toEqual({
      extension: "dwg",
      mime: "application/octet-stream",
      opaqueDocument: true,
    });
    const textWithScriptInMiddle = Buffer.from("Meeting notes\nExample snippet: <script>alert(1)</script>\nEnd of notes\n");
    await expect(classifyOpaque(textWithScriptInMiddle, "txt")).resolves.toEqual({
      extension: "txt",
      mime: "application/octet-stream",
      opaqueDocument: true,
    });
    const emailWithHtmlPart = Buffer.from(
      "From: ops@example.test\r\nTo: zeus@example.test\r\nSubject: Order update\r\nMIME-Version: 1.0\r\n\r\n<!DOCTYPE html><html><body><p>Hello</p></body></html>\r\n",
    );
    await expect(classifyOpaque(emailWithHtmlPart, "eml")).resolves.toEqual({
      extension: "eml",
      mime: "application/octet-stream",
      opaqueDocument: true,
    });
  });

  it.each([
    ["PE / MZ executable", Buffer.from("MZ\x90\x00\x03\x00\x00\x00", "latin1")],
    ["ELF binary", Buffer.from("\x7fELF\x02\x01\x01\x00", "latin1")],
    ["Mach-O 64-bit", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00, 0x00, 0x01])],
    ["Mach-O fat / Java class", Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x02])],
    ["WebAssembly module", Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])],
    ["Unix shebang script", Buffer.from("#!/usr/bin/env bash\necho hi\n")],
    ["HTML document", Buffer.from("  <!doctype html><html><body>hi</body></html>")],
    ["UTF-8 BOM HTML", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<html><body>hi</body></html>")])],
    ["UTF-16LE HTML", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("<html><body>hi</body></html>", "utf16le")])],
    ["SVG markup", Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")],
    ["XML declaration", Buffer.from("<?xml version=\"1.0\"?><root/>")],
    ["PHP script", Buffer.from("<?php echo 1; ?>")],
    ["Empty buffer", Buffer.alloc(0)],
  ])("blocks dangerous opaque content disguised under a custom extension: %s", async (_label, payload) => {
    if (payload.length > 0) expect(hasDangerousOpaqueContent(payload)).toBe(true);
    await expect(classifyOpaque(payload, "csv")).resolves.toBeNull();
  });

  it("refuses denied extensions even if classifyOpaqueDocument is invoked directly", async () => {
    await expect(classifyOpaque(Buffer.from("plain text"), "exe")).resolves.toBeNull();
    await expect(classifyOpaque(Buffer.from("plain text"), "svg")).resolves.toBeNull();
  });
});
