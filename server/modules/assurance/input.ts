import { z } from "zod";
import { ULID_PATTERN } from "../../core/ids.js";

export const publicId = z.string().regex(ULID_PATTERN);
export const totpCode = z.string().regex(/^[0-9]{6}$/);
export const totpFactor = z.strictObject({ method: z.literal("totp"), code: totpCode });
const recoveryFactor = z.strictObject({ method: z.literal("recovery_code"), code: z.string().min(32).max(40) });
const b64 = (max: number) => z.string().min(1).max(max).regex(/^[A-Za-z0-9_-]+$/);
const envelope = {
  id: b64(1400), rawId: b64(1400), type: z.literal("public-key"),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  // The RP requests no extensions and makes no authorization decisions from extension output.
  clientExtensionResults: z.custom<object>((value) =>
    value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0),
};
export const registrationResponse = z.strictObject({
  ...envelope,
  response: z.strictObject({
    clientDataJSON: b64(8192),
    attestationObject: b64(32_768),
    authenticatorData: b64(8192).optional(),
    publicKey: b64(8192).optional(),
    publicKeyAlgorithm: z.number().int().min(-65_536).max(65_536).optional(),
    transports: z.array(z.string().regex(/^[a-z-]{1,32}$/)).max(8).optional(),
  }),
});
export const authenticationResponse = z.strictObject({
  ...envelope,
  response: z.strictObject({
    clientDataJSON: b64(8192),
    authenticatorData: b64(8192),
    signature: b64(8192),
    userHandle: b64(128).optional(),
  }),
});
const passkeyFactor = z.strictObject({ method: z.literal("passkey"), challengeId: publicId, response: authenticationResponse });
/** Increment 17: a 6-digit e-mail code; accepted only where the effective method allows it (checked server-side). */
const emailCodeFactor = z.strictObject({ method: z.literal("email_code"), code: totpCode });
export const factorInput = z.discriminatedUnion("method", [
  totpFactor,
  recoveryFactor,
  passkeyFactor,
  emailCodeFactor,
]);
export const reissueFactor = z.discriminatedUnion("method", [totpFactor, passkeyFactor]);
export type SecondFactorInput = z.infer<typeof factorInput>;
export const passkeyName = z.string().max(160).transform((value) => value.normalize("NFC").trim())
  .pipe(z.string().min(1).max(80).refine((value) => !/[\p{Cc}\p{Bidi_Control}]/u.test(value), "Use a name without control characters."));
export const passwordInput = z.string().min(1).max(512);
export const adminCredentialInput = z.discriminatedUnion("mode", [
  z.strictObject({ customerId: publicId, mode: z.literal("email_link") }),
  z.strictObject({ customerId: publicId, mode: z.literal("generate_temporary") }),
  z.strictObject({ customerId: publicId, mode: z.literal("enter_temporary"), password: passwordInput }),
]);
export const sendEmailCodeInput = z.strictObject({
  purpose: z.enum(["challenge", "step_up", "method_change"]),
  password: passwordInput.optional(),
});
export type SendEmailCodeInput = z.infer<typeof sendEmailCodeInput>;
const mfaMethodValue = z.enum(["authenticator", "email", "both"]);
/** Customers are addressed by `customerId`, staff and administrators by `staffId` (both are user public IDs). */
export const adminMfaTarget = z.union([
  z.strictObject({ customerId: publicId }),
  z.strictObject({ staffId: publicId }),
]);
export type AdminMfaTarget = z.infer<typeof adminMfaTarget>;
export const adminSetMfaMethodInput = z.union([
  z.strictObject({ customerId: publicId, method: mfaMethodValue }),
  z.strictObject({ staffId: publicId, method: mfaMethodValue }),
]);
export type AdminSetMfaMethodInput = z.infer<typeof adminSetMfaMethodInput>;
export type AdminCredentialInput = z.infer<typeof adminCredentialInput>;
