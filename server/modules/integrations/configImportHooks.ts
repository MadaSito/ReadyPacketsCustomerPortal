/**
 * Increment 24 (contract C10.2, C10.3; review M1, M4, L8): configuration-import hooks for the SMTP, Microsoft Graph
 * and Stripe connections. Owner: integrations engineer. Registered by `createIntegrationsModule`.
 *
 * Each hook runs the owner page's own checks (egress pre-check and field checks for SMTP, the sender mailbox rule
 * and egress preset for Graph, the publishable-key rule for Stripe) and its own capability with fresh step-up in
 * the transaction. It is stricter than the owner page in one way (C10.4.1): the file's endpoint was not typed on
 * this portal, so a changed endpoint or identity with a configured secret clears the secret, its `*Last4` and the
 * verified state, and turns the flag off. Writes go config → secret rule → flag (L8).
 */
import { roleHasCapability, type Capability } from "../../../shared/capabilities.js";
import type { ModuleDeps } from "../../container.js";
import { DomainError, validation } from "../../core/errors.js";
import type { SessionPrincipal, Tx } from "../../core/types.js";
import type { ConfigHookIncoming, ConfigHookPreview, ConfigImportHook } from "../platform/configImportHooks.js";
import { emailCodeSentence } from "../platform/configTransferPolicy.js";
import { isSecretConfigured, readSetting, writeSetting } from "../platform/index.js";
import { flagKey } from "../platform/settingsRegistry.js";
import { assertAdminStepUpAnyInTx, assertIntegrationsManageInTx } from "./authz.js";
import type { EgressPolicy } from "./egress.js";
import { isCompleteGraphCredentials } from "./graph/service.js";
import type { GraphTokenCache } from "./graph/tokenCache.js";
import type { ProviderChecksStore } from "./providerChecks.js";
import {
  INTEGRATIONS_GRAPH_CLIENT_SECRET,
  INTEGRATIONS_GRAPH_CONFIG,
  INTEGRATIONS_GRAPH_FLAG,
  INTEGRATIONS_SMTP_CONFIG,
  INTEGRATIONS_SMTP_FLAG,
  INTEGRATIONS_SMTP_PASSWORD,
  INTEGRATIONS_STRIPE_CONFIG,
  INTEGRATIONS_STRIPE_FLAG,
  INTEGRATIONS_STRIPE_SECRET_KEY,
  INTEGRATIONS_STRIPE_WEBHOOK_SECRET,
  hasNoHeaderInjection,
  readIntegrationFlag,
  safeEmailAddressSchema,
  type GraphConfigSetting,
  type SmtpConfigSetting,
  type StripeConfigSetting,
} from "./settings.js";
import { isCompleteSmtpEndpoint, legacySenderFromCfg, readSharedMailSenderFromStore } from "./smtp.js";

const MAIL_ADMIN_CAPABILITIES: readonly Capability[] = ["integrations.manage", "mail.manage"];
const SMTP_FLAG = flagKey(INTEGRATIONS_SMTP_FLAG.flag);
const GRAPH_FLAG = flagKey(INTEGRATIONS_GRAPH_FLAG.flag);
const STRIPE_FLAG = flagKey(INTEGRATIONS_STRIPE_FLAG.flag);
const MAIL_SENDER_KEY = "jobs.mail.sender";
const STAYS_OFF = "Stays off: verify again first.";

export interface IntegrationHookDeps {
  deps: ModuleDeps;
  checks: ProviderChecksStore;
  egress: EgressPolicy;
  graphTokenCache: GraphTokenCache;
}

const mailCapable = (role: SessionPrincipal["role"]) => MAIL_ADMIN_CAPABILITIES.some((c) => roleHasCapability(role, c));

type Plan<C> = {
  next: C;
  /** The secret(s) are configured and the endpoint/identity changed: they are cleared in this apply. */
  clearing: boolean;
  endpointChanged: boolean;
  flagNext: boolean;
  flagWrite: boolean;
  rejected: ConfigHookPreview["rejected"];
};

function rejectKey(incoming: ConfigHookIncoming, configKey: string, flag: string): string {
  return incoming.has(flag) ? flag : configKey;
}

/* ------------------------------------------------------------------------------------------------ SMTP */

interface SmtpPrepared {
  /** The endpoint the egress verdict is for (null when the file carries no SMTP config). */
  endpoint: string | null;
  allowed: boolean;
}

const endpointKey = (cfg: SmtpConfigSetting): string => JSON.stringify([cfg.host.toLowerCase(), cfg.port, cfg.tlsMode]);

function createSmtpHook({ deps, checks, egress }: IntegrationHookDeps): ConfigImportHook {
  function validateFieldsSync(cfg: SmtpConfigSetting): boolean {
    if (cfg.host !== "" && !hasNoHeaderInjection(cfg.host)) return false;
    if (cfg.username !== "" && !hasNoHeaderInjection(cfg.username)) return false;
    if (cfg.fromAddress !== "" && !safeEmailAddressSchema.safeParse(cfg.fromAddress).success) return false;
    if (cfg.replyToAddress !== "" && !safeEmailAddressSchema.safeParse(cfg.replyToAddress).success) return false;
    // Same pre-check as the owner page (precheckSmtpPortAndTls); the schema already refuses port 25 and plaintext.
    return cfg.tlsMode === "starttls" || cfg.tlsMode === "implicit";
  }

  /**
   * N13: the egress check (DNS resolution, bounded by the egress DNS timeout) runs in `prepare`, before any
   * transaction, as the owner page does. Inside the transaction the verdict is re-checked by value: it must be for
   * exactly the endpoint being written.
   */
  async function prepare(_actor: SessionPrincipal, incoming: ConfigHookIncoming): Promise<SmtpPrepared> {
    const fileCfg = incoming.get(INTEGRATIONS_SMTP_CONFIG.key) as SmtpConfigSetting | undefined;
    if (!fileCfg) return { endpoint: null, allowed: true };
    const endpoint = endpointKey(fileCfg);
    if (fileCfg.host === "" || !validateFieldsSync(fileCfg)) return { endpoint, allowed: true };
    try {
      await egress.assertAllowed({ host: fileCfg.host, port: fileCfg.port, protocol: fileCfg.tlsMode === "implicit" ? "smtps:" : "smtp:" }, "smtp");
      return { endpoint, allowed: true };
    } catch (error) {
      if (error instanceof DomainError && error.code !== "AUDIT_UNAVAILABLE") return { endpoint, allowed: false };
      throw error;
    }
  }

  function validateFields(cfg: SmtpConfigSetting, prepared: unknown): boolean {
    if (!validateFieldsSync(cfg)) return false;
    const p = prepared as SmtpPrepared | undefined;
    if (!p || p.endpoint !== endpointKey(cfg)) {
      throw new DomainError("CONFLICT", "PREVIEW_STALE", "Settings changed since the preview. Preview the import again.");
    }
    return p.allowed;
  }

  async function plan(tx: Tx, incoming: ConfigHookIncoming, prepared: unknown): Promise<Plan<SmtpConfigSetting>> {
    const prev = await readSetting(deps.settings, INTEGRATIONS_SMTP_CONFIG, tx);
    const hasPassword = await isSecretConfigured(deps.settings, INTEGRATIONS_SMTP_PASSWORD, tx);
    const flagPrev = await readIntegrationFlag(deps.settings, INTEGRATIONS_SMTP_FLAG, tx);
    const fileCfg = incoming.get(INTEGRATIONS_SMTP_CONFIG.key) as SmtpConfigSetting | undefined;
    const rejected: ConfigHookPreview["rejected"] = [];
    let next = fileCfg ?? prev;
    if (fileCfg && !validateFields(fileCfg, prepared)) rejected.push({ key: INTEGRATIONS_SMTP_CONFIG.key, reason: "INVALID_VALUE" });
    // N12: host names are case-insensitive, so a case-only difference keeps the password.
    const endpointChanged =
      prev.host.toLowerCase() !== next.host.toLowerCase() || prev.port !== next.port || prev.tlsMode !== next.tlsMode || prev.username !== next.username;
    const clearing = endpointChanged && hasPassword;
    if (clearing) next = { ...next, passwordLast4: null };
    const fileFlag = incoming.get(SMTP_FLAG) as boolean | undefined;
    const flagNext = clearing ? false : (fileFlag ?? flagPrev);
    if (flagNext && rejected.length === 0) {
      const sender = (await readSharedMailSenderFromStore(deps.settings, tx)) ?? legacySenderFromCfg(next);
      if (!isCompleteSmtpEndpoint(next, hasPassword) || !sender) {
        rejected.push({ key: rejectKey(incoming, INTEGRATIONS_SMTP_CONFIG.key, SMTP_FLAG), reason: "INCOMPLETE_CONNECTION" });
      }
    }
    return { next, clearing, endpointChanged, flagNext, flagWrite: fileFlag !== undefined || flagPrev !== flagNext, rejected };
  }

  return {
    id: "smtp",
    keys: [INTEGRATIONS_SMTP_CONFIG.key, SMTP_FLAG],
    watch: [INTEGRATIONS_SMTP_CONFIG.key, INTEGRATIONS_SMTP_PASSWORD.key, SMTP_FLAG, MAIL_SENDER_KEY],
    capability: MAIL_ADMIN_CAPABILITIES.join(" or "),
    hasCapability: mailCapable,
    prepare,
    async preview(tx, _actor, incoming, context) {
      const p = await plan(tx, incoming, context.prepared);
      const consequences: Record<string, string> = {};
      const off = emailCodeSentence(context.emailCodeAccounts);
      if (incoming.has(INTEGRATIONS_SMTP_CONFIG.key)) {
        consequences[INTEGRATIONS_SMTP_CONFIG.key] = p.clearing
          ? `SMTP password must be re-entered; mail will be off until verified again. ${off}`
          : p.endpointChanged
            ? "Changes the SMTP mail server; verify the connection again."
            : "Changes the sender details used for SMTP mail.";
      }
      if (incoming.has(SMTP_FLAG)) {
        consequences[SMTP_FLAG] = p.clearing ? STAYS_OFF : p.flagNext ? "Turns SMTP mail delivery on." : `Turns SMTP mail delivery off. ${off}`;
      }
      return { rejected: p.rejected, consequences, reenter: p.clearing ? [INTEGRATIONS_SMTP_PASSWORD.key] : [] };
    },
    async apply(tx, actor, incoming, prepared) {
      await assertAdminStepUpAnyInTx(deps, actor, tx, MAIL_ADMIN_CAPABILITIES);
      const p = await plan(tx, incoming, prepared);
      if (p.rejected.length > 0) throw validation("IMPORT_HAS_REJECTIONS", "The SMTP settings in this file cannot be imported. Nothing was changed.");
      await writeSetting(deps.settings, INTEGRATIONS_SMTP_CONFIG, p.next, tx);
      if (p.clearing) await deps.settings.setSecret(INTEGRATIONS_SMTP_PASSWORD.key, null, tx);
      if (p.flagWrite) await deps.settings.set(SMTP_FLAG, p.flagNext, tx);
      if (p.endpointChanged) await checks.clearVerification("smtp", tx);
      const hasPassword = await isSecretConfigured(deps.settings, INTEGRATIONS_SMTP_PASSWORD, tx);
      await deps.audit.record(
        {
          category: "integration",
          eventName: "integration.smtp.updated",
          action: "update",
          outcome: "completed",
          severity: "INFO",
          provider: "smtp",
          resource: { type: "integration_provider", publicId: "smtp" },
          attributes: {
            enabled: p.flagNext,
            port: p.next.port,
            tls_mode: p.next.tlsMode,
            password_updated: p.clearing,
            configured: isCompleteSmtpEndpoint(p.next, hasPassword),
          },
        },
        tx,
      );
    },
  };
}

/* ----------------------------------------------------------------------------------------------- Graph */

interface GraphPrepared {
  preset: boolean;
}

function createGraphHook({ deps, checks, egress, graphTokenCache }: IntegrationHookDeps): ConfigImportHook {
  /** N13: the egress preset read runs before any transaction (it reads the allowlist on its own connection). */
  async function prepare(): Promise<GraphPrepared> {
    const presets = await egress.listPresets();
    return { preset: Boolean(presets.find((p) => p.key === "microsoft_graph")?.enabled) };
  }

  async function plan(tx: Tx, incoming: ConfigHookIncoming, prepared: unknown): Promise<Plan<GraphConfigSetting> & { credentialsChanged: boolean; preset: boolean }> {
    const prev = await readSetting(deps.settings, INTEGRATIONS_GRAPH_CONFIG, tx);
    const hasSecret = await isSecretConfigured(deps.settings, INTEGRATIONS_GRAPH_CLIENT_SECRET, tx);
    const flagPrev = await readIntegrationFlag(deps.settings, INTEGRATIONS_GRAPH_FLAG, tx);
    const fileCfg = incoming.get(INTEGRATIONS_GRAPH_CONFIG.key) as GraphConfigSetting | undefined;
    const rejected: ConfigHookPreview["rejected"] = [];
    const base = fileCfg ? { ...fileCfg, tenantId: fileCfg.tenantId.trim().toLowerCase(), clientId: fileCfg.clientId.trim().toLowerCase() } : prev;
    const endpointChanged = prev.tenantId !== base.tenantId || prev.clientId !== base.clientId;
    const credentialsChanged = endpointChanged || prev.senderMailbox !== base.senderMailbox;
    const clearing = endpointChanged && hasSecret;
    // The destination keeps its own credential counter; bump it like the owner page does.
    const next: GraphConfigSetting = {
      ...base,
      clientSecretLast4: clearing ? null : (prev.clientSecretLast4 ?? null),
      credentialVersion: (prev.credentialVersion ?? 0) + (credentialsChanged ? 1 : 0),
    };
    const sharedSender = await readSharedMailSenderFromStore(deps.settings, tx);
    const smtpCfg = await readSetting(deps.settings, INTEGRATIONS_SMTP_CONFIG, tx);
    const from = sharedSender?.fromAddress || (safeEmailAddressSchema.safeParse(smtpCfg.fromAddress).success ? smtpCfg.fromAddress.trim() : "");
    const mailbox = next.senderMailbox.trim();
    const mailboxMatches = from !== "" && (mailbox === "" || mailbox.toLowerCase() === from.trim().toLowerCase());
    if (fileCfg && mailbox !== "" && from !== "" && !mailboxMatches) rejected.push({ key: INTEGRATIONS_GRAPH_CONFIG.key, reason: "INVALID_VALUE" });
    const fileFlag = incoming.get(GRAPH_FLAG) as boolean | undefined;
    const flagNext = clearing ? false : (fileFlag ?? flagPrev);
    const preset = (prepared as GraphPrepared | undefined)?.preset === true;
    if (flagNext && rejected.length === 0 && !(isCompleteGraphCredentials(next, hasSecret) && mailboxMatches && preset)) {
      rejected.push({ key: rejectKey(incoming, INTEGRATIONS_GRAPH_CONFIG.key, GRAPH_FLAG), reason: "INCOMPLETE_CONNECTION" });
    }
    return { next, clearing, endpointChanged, credentialsChanged, preset, flagNext, flagWrite: fileFlag !== undefined || flagPrev !== flagNext, rejected };
  }

  return {
    id: "graph",
    keys: [INTEGRATIONS_GRAPH_CONFIG.key, GRAPH_FLAG],
    watch: [INTEGRATIONS_GRAPH_CONFIG.key, INTEGRATIONS_GRAPH_CLIENT_SECRET.key, GRAPH_FLAG, INTEGRATIONS_SMTP_CONFIG.key, MAIL_SENDER_KEY],
    capability: MAIL_ADMIN_CAPABILITIES.join(" or "),
    hasCapability: mailCapable,
    prepare,
    async preview(tx, _actor, incoming, context) {
      const p = await plan(tx, incoming, context.prepared);
      const consequences: Record<string, string> = {};
      const off = emailCodeSentence(context.emailCodeAccounts);
      if (incoming.has(INTEGRATIONS_GRAPH_CONFIG.key)) {
        consequences[INTEGRATIONS_GRAPH_CONFIG.key] = p.clearing
          ? `Microsoft Graph client secret must be re-entered; mail will be off until verified again. ${off}`
          : p.credentialsChanged
            ? "Changes the Microsoft Graph connection; verify the connection again."
            : "Changes the Microsoft Graph settings.";
      }
      if (incoming.has(GRAPH_FLAG)) {
        consequences[GRAPH_FLAG] = p.clearing ? STAYS_OFF : p.flagNext ? "Turns Microsoft Graph mail delivery on." : `Turns Microsoft Graph mail delivery off. ${off}`;
      }
      return { rejected: p.rejected, consequences, reenter: p.clearing ? [INTEGRATIONS_GRAPH_CLIENT_SECRET.key] : [] };
    },
    async apply(tx, actor, incoming, prepared) {
      await assertAdminStepUpAnyInTx(deps, actor, tx, MAIL_ADMIN_CAPABILITIES);
      const p = await plan(tx, incoming, prepared);
      if (p.rejected.length > 0) throw validation("IMPORT_HAS_REJECTIONS", "The Microsoft Graph settings in this file cannot be imported. Nothing was changed.");
      await writeSetting(deps.settings, INTEGRATIONS_GRAPH_CONFIG, p.next, tx);
      if (p.clearing) await deps.settings.setSecret(INTEGRATIONS_GRAPH_CLIENT_SECRET.key, null, tx);
      if (p.flagWrite) await deps.settings.set(GRAPH_FLAG, p.flagNext, tx);
      if (p.credentialsChanged) {
        await checks.clearVerification("graph", tx);
        graphTokenCache.clear();
      }
      await deps.audit.record(
        {
          category: "integration",
          eventName: "integration.graph.updated",
          action: "update",
          outcome: "completed",
          severity: "INFO",
          provider: "graph",
          resource: { type: "integration_provider", publicId: "graph" },
          attributes: {
            enabled: p.flagNext,
            secret_updated: p.clearing,
            egress_preset_enabled: p.preset,
            configured: isCompleteGraphCredentials(p.next, await isSecretConfigured(deps.settings, INTEGRATIONS_GRAPH_CLIENT_SECRET, tx)),
          },
        },
        tx,
      );
    },
  };
}

/* ---------------------------------------------------------------------------------------------- Stripe */

const PUBLISHABLE_KEY = /^pk_(?:test|live)_[A-Za-z0-9]{10,200}$/;

function createStripeHook({ deps, checks }: IntegrationHookDeps): ConfigImportHook {
  async function plan(tx: Tx, incoming: ConfigHookIncoming): Promise<Plan<StripeConfigSetting>> {
    const prev = await readSetting(deps.settings, INTEGRATIONS_STRIPE_CONFIG, tx);
    const fileCfg = incoming.get(INTEGRATIONS_STRIPE_CONFIG.key) as StripeConfigSetting | undefined;
    const rejected: ConfigHookPreview["rejected"] = [];
    const next = fileCfg ? { ...fileCfg, publishableKey: fileCfg.publishableKey.trim() } : prev;
    if (fileCfg && next.publishableKey !== "" && !PUBLISHABLE_KEY.test(next.publishableKey)) {
      rejected.push({ key: INTEGRATIONS_STRIPE_CONFIG.key, reason: "INVALID_VALUE" });
    }
    const endpointChanged = prev.publishableKey !== next.publishableKey;
    const anySecret =
      (await isSecretConfigured(deps.settings, INTEGRATIONS_STRIPE_SECRET_KEY, tx)) ||
      (await isSecretConfigured(deps.settings, INTEGRATIONS_STRIPE_WEBHOOK_SECRET, tx));
    // The Stripe receiver is inert in this release: its flag is always forced off (the owner page does the same).
    if (incoming.get(STRIPE_FLAG) === true) rejected.push({ key: STRIPE_FLAG, reason: "INCOMPLETE_CONNECTION" });
    return { next, clearing: endpointChanged && anySecret, endpointChanged, flagNext: false, flagWrite: true, rejected };
  }

  return {
    id: "stripe",
    keys: [INTEGRATIONS_STRIPE_CONFIG.key, STRIPE_FLAG],
    watch: [INTEGRATIONS_STRIPE_CONFIG.key, INTEGRATIONS_STRIPE_SECRET_KEY.key, INTEGRATIONS_STRIPE_WEBHOOK_SECRET.key, STRIPE_FLAG],
    capability: "integrations.manage",
    hasCapability: (role) => roleHasCapability(role, "integrations.manage"),
    async preview(tx, _actor, incoming) {
      const p = await plan(tx, incoming);
      const consequences: Record<string, string> = {};
      if (incoming.has(INTEGRATIONS_STRIPE_CONFIG.key)) {
        consequences[INTEGRATIONS_STRIPE_CONFIG.key] = p.clearing
          ? "Stripe secret key and webhook signing secret must be re-entered."
          : "Changes the Stripe diagnostic receiver settings.";
      }
      if (incoming.has(STRIPE_FLAG)) consequences[STRIPE_FLAG] = "Stays off: Stripe is managed in Payments.";
      return {
        rejected: p.rejected,
        consequences,
        reenter: p.clearing ? [INTEGRATIONS_STRIPE_SECRET_KEY.key, INTEGRATIONS_STRIPE_WEBHOOK_SECRET.key] : [],
      };
    },
    async apply(tx, actor, incoming) {
      await assertIntegrationsManageInTx(deps, actor, tx);
      const p = await plan(tx, incoming);
      if (p.rejected.length > 0) throw validation("IMPORT_HAS_REJECTIONS", "The Stripe settings in this file cannot be imported. Nothing was changed.");
      await writeSetting(deps.settings, INTEGRATIONS_STRIPE_CONFIG, p.next, tx);
      if (p.clearing) {
        await deps.settings.setSecret(INTEGRATIONS_STRIPE_SECRET_KEY.key, null, tx);
        await deps.settings.setSecret(INTEGRATIONS_STRIPE_WEBHOOK_SECRET.key, null, tx);
        await checks.clearVerification("stripe", tx);
      }
      await deps.settings.set(STRIPE_FLAG, false, tx);
      await deps.audit.record(
        {
          category: "integration",
          eventName: "integration.stripe.diagnostic_updated",
          action: "update",
          outcome: "completed",
          severity: "INFO",
          provider: "stripe",
          resource: { type: "integration_provider", publicId: "stripe" },
          attributes: {
            enabled: false,
            secret_key_updated: p.clearing,
            webhook_secret_updated: p.clearing,
            tolerance_seconds: p.next.webhookToleranceSeconds,
          },
        },
        tx,
      );
    },
  };
}

export function createIntegrationConfigImportHooks(input: IntegrationHookDeps): ConfigImportHook[] {
  return [createSmtpHook(input), createGraphHook(input), createStripeHook(input)];
}
