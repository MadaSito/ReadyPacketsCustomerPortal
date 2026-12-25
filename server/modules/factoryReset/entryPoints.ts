/**
 * Increment 25 (D10, A1, B5, B10.5): entry-point manifest and the pure decision the central gate applies while a
 * factory reset holds it. Fail closed: anything not named here as allowed is refused while the gate is held.
 *
 *  - Express routes are classified by effect, never by method (B5.1). Every module raw route is listed; the
 *    manifest test fails when a mounted route is missing or a listed route is gone.
 *  - tRPC procedures are decided by exact path (no prefixes, no wildcards, B5.6). A batch is refused as a whole if
 *    any path is refused (B5.5). Queries are also an exact allowlist: the run screens and the sign-in steps need a
 *    handful of reads, and a query that writes cannot slip through by being a query (B5.4).
 *  - Sign-in step procedures pass only when the session is not full and the server put their step first
 *    (`pendingSteps[0]`), never because the client asked (A1, B10.5).
 */
import type { TransitionStep } from "../../../shared/domain.js";

export type RouteEffect = "read_only" | "writer";

export interface RouteEntry {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Express template under `/api` (module raw routes). */
  readonly path: string;
  readonly effect: RouteEffect;
  readonly note: string;
}

/**
 * Every module raw route mounted by `server/http/moduleRoutes.ts`. Only `read_only` routes pass while the gate is
 * held; `writer` routes answer 503 `FACTORY_RESET_IN_PROGRESS` whatever their method.
 */
export const MODULE_ROUTES: readonly RouteEntry[] = Object.freeze([
  { method: "GET", path: "/identity/sso/start", effect: "writer", note: "writes sso_auth_requests (B5.2)" },
  { method: "GET", path: "/identity/saml/start", effect: "writer", note: "writes sso_auth_requests" },
  { method: "GET", path: "/identity/saml/metadata", effect: "read_only", note: "static SP metadata" },
  { method: "GET", path: "/identity/sso/callback", effect: "writer", note: "completes an SSO request (B5.2)" },
  { method: "POST", path: "/identity/sso/complete", effect: "writer", note: "issues a session" },
  { method: "POST", path: "/files/upload/:orderId", effect: "writer", note: "upload" },
  { method: "GET", path: "/files/orders/:orderPublicId/:filePublicId/document", effect: "writer", note: "writes file_access_log (B5.2)" },
  { method: "POST", path: "/files/orders/:orderPublicId/:filePublicId/document", effect: "writer", note: "document save" },
  { method: "POST", path: "/files/playback", effect: "writer", note: "issues a playback grant" },
  { method: "GET", path: "/files/playback/:publicId", effect: "writer", note: "writes file_access_log and tickets (B5.2)" },
  { method: "POST", path: "/files/download", effect: "writer", note: "redeems a download ticket" },
  { method: "POST", path: "/files/archives/download", effect: "writer", note: "redeems an archive ticket" },
  { method: "GET", path: "/compliance/invoices/:invoiceId/pdf", effect: "writer", note: "document access log" },
  { method: "GET", path: "/compliance/receipts/:receiptId/pdf", effect: "writer", note: "document access log" },
  { method: "GET", path: "/compliance/refund-notes/:noteId/pdf", effect: "writer", note: "document access log" },
  { method: "GET", path: "/audit/exports/:exportId/download", effect: "writer", note: "records the download" },
  { method: "POST", path: "/platform/presentation/images", effect: "writer", note: "branding upload" },
  { method: "GET", path: "/platform/presentation/images/:id", effect: "read_only", note: "branding image for the shell" },
  { method: "POST", path: "/portable/imports", effect: "writer", note: "import upload" },
  { method: "GET", path: "/portable/exports/:exportId/download", effect: "writer", note: "records the download" },
  { method: "GET", path: "/backup/archives/:publicId/download", effect: "writer", note: "records the download" },
  { method: "POST", path: "/knowledge/attachments/download", effect: "writer", note: "redeems a ticket" },
  { method: "POST", path: "/knowledge/attachments/:articlePublicId", effect: "writer", note: "attachment upload" },
  { method: "GET", path: "/referrals/hold", effect: "writer", note: "sets the referral hold cookie and records it" },
  { method: "POST", path: "/referrals/hold", effect: "writer", note: "referral hold" },
  { method: "DELETE", path: "/referrals/hold", effect: "writer", note: "referral hold" },
  { method: "GET", path: "/storage/oauth/redirect-uri/:provider", effect: "read_only", note: "computed redirect URI" },
  { method: "POST", path: "/storage/oauth/start", effect: "writer", note: "starts a storage connection" },
  { method: "POST", path: "/storage/oauth/disconnect", effect: "writer", note: "storage connection" },
  { method: "POST", path: "/storage/oauth/finish", effect: "writer", note: "storage connection" },
  { method: "GET", path: "/storage/oauth/callback/:provider", effect: "writer", note: "writes storage_connections (B5.2)" },
]);

/** Writer GETs the reviewer named (L-C). The manifest test fails if any of them is ever classified read-only. */
export const KNOWN_WRITER_GETS: readonly string[] = Object.freeze([
  "/identity/sso/start",
  "/identity/sso/callback",
  "/storage/oauth/callback/:provider",
  "/files/orders/:orderPublicId/:filePublicId/document",
  "/files/playback/:publicId",
]);

/** App-level `/api` paths outside module routers that pass while held (exact; GET/HEAD only). */
export const APP_READ_ONLY_PATHS: readonly string[] = Object.freeze(["/api/csrf"]);

/** The nine factory-reset procedures of the Frozen API (A1 shorthand `factoryReset.*`, B5.6). */
export const FACTORY_RESET_PROCEDURES: readonly string[] = Object.freeze([
  "factoryReset.readiness",
  "factoryReset.current",
  "factoryReset.preview",
  "factoryReset.confirm",
  "factoryReset.cancel",
  "factoryReset.start",
  "factoryReset.continue",
  "factoryReset.abandon",
  "factoryReset.report",
]);

/** Always allowed (sessions are issued to administrators only while held, D10.3). */
export const TRPC_ALWAYS: readonly string[] = Object.freeze([
  "identity.signIn",
  "identity.signOut",
  ...FACTORY_RESET_PROCEDURES,
]);

/** Allowed only from a full session with no pending steps. */
export const TRPC_FULL_SESSION_ONLY: readonly string[] = Object.freeze(["assurance.stepUp"]);

/**
 * Sign-in step procedures (A1, as amended by B5.7/B5.8 and B10.5). Each passes only when the caller's session is
 * NOT full and the server-derived `pendingSteps[0]` equals the step.
 */
export const TRPC_SIGN_IN_STEPS: Readonly<Record<string, TransitionStep>> = Object.freeze({
  "identity.changePassword": "change_password",
  "identity.verifyEmail": "verify_email",
  "identity.resendVerification": "verify_email",
  "assurance.challenge": "mfa_challenge",
  "assurance.beginPasskeyAuthentication": "mfa_challenge",
  "assurance.beginTotpEnrollment": "enroll_mfa",
  "assurance.confirmTotpEnrollment": "enroll_mfa",
  "assurance.acknowledgeRecoveryCodes": "acknowledge_recovery_codes",
  "assurance.recoverUnacknowledgedCodes": "acknowledge_recovery_codes",
  "compliance.policies.enforcement.accept": "accept_policy",
});

/**
 * Reads the run, maintenance and sign-in screens need while held. Each must leave every table except the named
 * exclusions unchanged (B5.3, B10.2); the read-only checksum test calls each one.
 */
export const TRPC_READS: readonly string[] = Object.freeze([
  "identity.me",
  "identity.passwordPolicy",
  "identity.sso.publicConfig",
  "assurance.getState",
  "platform.bootstrap",
  "platform.presentation",
  "platform.setupStatus",
  "jobs.maintenanceBanner",
  "jobs.maintenance.customerAccess",
  "jobs.admin.maintenance",
  "jobs.admin.customerMaintenance",
  "compliance.policies.enforcement.pending",
]);

/**
 * Elective procedures the reviewer and the lead named as refused (A1, B5.6, B10.5). The test asserts none of them
 * is allowed in any session state; they are a subset of "everything else".
 */
export const NAMED_REFUSED: readonly string[] = Object.freeze([
  "identity.register",
  "identity.requestPasswordReset",
  "identity.resetPassword",
  "identity.activateAccount",
  "assurance.sendEmailCode",
  "assurance.regenerateRecoveryCodes",
  "assurance.disableTotp",
  "assurance.beginPasskeyRegistration",
  "assurance.finishPasskeyRegistration",
  "assurance.renamePasskey",
  "assurance.removePasskey",
  "assurance.beginMfaMethodChange",
  "assurance.commitMfaMethodChange",
  "assurance.cancelMfaMethodChange",
  "assurance.chooseMfaMethod",
  "assurance.resetMfaChoice",
  "compliance.policies.enforcement.decline",
]);

export interface GateSession {
  readonly state: "full" | "remediation";
  readonly pendingSteps: readonly TransitionStep[];
}

export type GateDecision = { readonly allow: true } | { readonly allow: false; readonly path?: string };

const always = new Set(TRPC_ALWAYS);
const fullOnly = new Set(TRPC_FULL_SESSION_ONLY);
const reads = new Set(TRPC_READS);

/** Decision for one tRPC path while the gate is held. */
export function decideProcedure(path: string, session: GateSession | null): boolean {
  if (always.has(path) || reads.has(path)) return true;
  if (fullOnly.has(path)) return session !== null && session.state === "full" && session.pendingSteps.length === 0;
  if (Object.hasOwn(TRPC_SIGN_IN_STEPS, path)) {
    return session !== null && session.state !== "full" && session.pendingSteps[0] === TRPC_SIGN_IN_STEPS[path];
  }
  return false;
}

/** A batch passes only if every path passes (B5.5). */
export function decideBatch(paths: readonly string[], session: GateSession | null): GateDecision {
  if (paths.length === 0) return { allow: false };
  for (const path of paths) if (!decideProcedure(path, session)) return { allow: false, path };
  return { allow: true };
}

const compiled = MODULE_ROUTES.map((route) => ({
  route,
  pattern: new RegExp(`^/api${route.path.split("/").map((part) => (part.startsWith(":") ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`),
}));

/** The manifest entry for an `/api` request, if any (exact method, template match). */
export function matchModuleRoute(method: string, path: string): RouteEntry | undefined {
  const m = method === "HEAD" ? "GET" : method;
  return compiled.find(({ route, pattern }) => route.method === m && pattern.test(path))?.route;
}

/**
 * Decision for a non-tRPC HTTP request while held. `/api/trpc` is decided by `decideBatch`. Everything under `/api`
 * that is not a listed read-only route or app read-only path is refused, which covers the isolated routers, the
 * SAML ACS, the signed webhooks and the mail preview. Outside `/api` only GET/HEAD pass (static shell, probes).
 */
export function decideHttp(method: string, path: string): boolean {
  const safe = method === "GET" || method === "HEAD";
  if (path !== "/api" && !path.startsWith("/api/")) return safe;
  if (safe && APP_READ_ONLY_PATHS.includes(path)) return true;
  const entry = matchModuleRoute(method, path);
  return entry?.effect === "read_only";
}
