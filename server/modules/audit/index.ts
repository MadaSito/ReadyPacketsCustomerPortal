/**
 * Audit module (audit center) — public service surface and factory. Owner: audit maintainer.
 * Reached as `deps.services.auditCenter` (the emitter is `deps.audit`). See API.md.
 */
import type { ModuleDeps } from "../../container.js";
import type { ModuleHealth, ModuleLifecycle, SessionPrincipal } from "../../core/types.js";
import type { AuditCtx } from "./access.js";
import * as cases from "./cases.js";
import * as incidents from "./correlation/incidents.js";
import { createChainService, HORIZON_MS, type ChainVerification } from "./chain.js";
import { isDurableAuditEmitter } from "./emitter.js";
import { projectForExternal, type AuditEnvelope, type ExternalAuditEvent } from "./envelope.js";
import * as exportsSvc from "./exports.js";
import * as integrity from "./integrity.js";
import * as orderActivity from "./orderActivity.js";
import * as retention from "./retention.js";
import * as searchSvc from "./search.js";
import { TRIGGER_CATALOGUE, type TriggerCatalogueEntry } from "./triggerCatalogue.js";
import type { AuditTap, AuditTapStats } from "./tap.js";

export type { AuditEnvelope, ExternalAuditEvent } from "./envelope.js";
export type { ChainVerification } from "./chain.js";
export type { AuditTap, AuditTapEvent, AuditTapStats } from "./tap.js";
export { AUTOMATION_ORIGIN_PREFIX, automationCorrelationId, isAutomationOrigin } from "./tap.js";
export type { TriggerCatalogueEntry, TriggerField, TriggerRecipient } from "./triggerCatalogue.js";
export { TRIGGER_CATALOGUE } from "./triggerCatalogue.js";
export type { OrderActivityCategory, OrderActivityCustomerItem, OrderActivityPage, OrderActivityStaffItem, OrderStatusHistoryItem, OrderStatusHistoryPage } from "./orderActivity.js";
export { ORDER_ACTIVITY_CATALOGUE, ORDER_ACTIVITY_CATEGORIES } from "./orderActivity.js";
export type { CloseReason, IncidentDetail, IncidentEventItem, IncidentStatus, IncidentSummary, IncidentTimelineItem, RulesView } from "./correlation/incidents.js";
export { BAN_DURATIONS, CLOSE_REASONS, CORRELATION_JOB, INCIDENT_STATUSES } from "./correlation/incidents.js";
export type { CorrelationConfig, IncidentSeverity, RuleKey, RuleParams } from "./correlation/rules.js";
export { BOUNDS as CORRELATION_BOUNDS, INCIDENT_SEVERITIES, RULE_INFO, RULE_KEYS } from "./correlation/rules.js";
export type { AuditQuery, Group as AuditQueryGroup, Term as AuditQueryTerm, PivotKind, StatBucket, StatDimension } from "./query.js";

export const SEAL_JOB = "audit.chain.seal";
export const SWEEP_JOB = "audit.chain.sweep";
export const CHECKPOINT_JOB = "audit.checkpoint.create";

type P = SessionPrincipal;
type Tail<F> = F extends (ctx: AuditCtx, principal: P, ...rest: infer R) => infer O ? (principal: P, ...rest: R) => O : never;

export interface AuditModule extends ModuleLifecycle {
  /* ---- for other modules (SIEM, backup, portable) — no principal: trusted server-side callers only ---- */
  readEventsAfter(cursor: string | null, limit: number, upToSeq?: number): Promise<{ events: AuditEnvelope[]; nextCursor: string | null; headSeq: number; pruned: number; missing: number }>;
  readSealedEventsByIds(eventIds: readonly string[]): Promise<{ events: AuditEnvelope[]; unsealedEventIds: string[] }>;
  projectForExternal(event: AuditEnvelope): ExternalAuditEvent;
  sealPending(options?: { fullScan?: boolean; lockWaitTimeoutSec?: number }): Promise<{ sealed: number; headSeq: number }>;
  createSystemCheckpoint(reason: "factory_reset"): Promise<{ publicId: string; seq: number; headHash: string }>;
  verifyChain(options?: { fromSeq?: number; maxEvents?: number }): Promise<ChainVerification>;
  /**
   * Package J: installs the in-transaction tap (automations module, from its `init()`). Throws when the
   * emitter is not the durable emitter (fail closed: a fake emitter would silently never trigger).
   */
  registerTap(tap: AuditTap): () => void;
  tapStats(): AuditTapStats | null;
  /** The curated trigger catalogue (event names, labels, condition/template fields, addressable people). */
  triggerCatalogue(): readonly TriggerCatalogueEntry[];

  /**
   * Part B (S2): order-scoped history for the order page. Customers and staff alike; access is the orders
   * read policy; customers get the customer-safe projection.
   */
  orderActivity: Tail<typeof orderActivity.listOrderActivity>;
  /** S2 left column: status transitions and renames (orders ports), same projections. */
  orderStatusHistory: Tail<typeof orderActivity.listOrderStatusHistory>;

  /* ---- audit center (principal-scoped, capability re-checked, self-audited) ---- */
  search: Tail<typeof searchSvc.search>;
  getEvent: Tail<typeof searchSvc.getEvent>;
  revealSourceAddress: Tail<typeof searchSvc.revealSourceAddress>;
  pivot: Tail<typeof searchSvc.pivot>;
  stats: Tail<typeof searchSvc.stats>;
  listSavedQueries: Tail<typeof cases.listSavedQueries>;
  saveQuery: Tail<typeof cases.saveQuery>;
  deleteSavedQuery: Tail<typeof cases.deleteSavedQuery>;
  listCases: Tail<typeof cases.listCases>;
  getCase: Tail<typeof cases.getCase>;
  createCase: Tail<typeof cases.createCase>;
  updateCaseStatus: Tail<typeof cases.updateCaseStatus>;
  attachEvents: Tail<typeof cases.attachEvents>;
  addCaseNote: Tail<typeof cases.addCaseNote>;
  requestExport: Tail<typeof exportsSvc.requestExport>;
  listExports: Tail<typeof exportsSvc.listExports>;
  openExportDownload: Tail<typeof exportsSvc.openExportDownload>;
  recordDownloadResult: Tail<typeof exportsSvc.recordDownloadResult>;
  integrityStatus: Tail<typeof integrity.integrityStatus>;
  verifyIntegrity: Tail<typeof integrity.verifyIntegrity>;
  listCheckpoints: Tail<typeof integrity.listCheckpoints>;
  createCheckpoint: Tail<typeof integrity.createCheckpointAsAdmin>;
  getRetention: Tail<typeof retention.getRetention>;
  setRetentionPolicy: Tail<typeof retention.setRetentionPolicy>;
  createLegalHold: Tail<typeof retention.createLegalHold>;
  releaseLegalHold: Tail<typeof retention.releaseLegalHold>;
  runRetention: Tail<typeof retention.runRetentionAsAdmin>;

  /* ---- increment 06, D7: security incidents (event correlation) ---- */
  /** Runs one correlation pass now (the job does this every minute). Trusted server-side callers only. */
  runCorrelation(): Promise<incidents.RunSummary>;
  listIncidents: Tail<typeof incidents.listIncidents>;
  getIncident: Tail<typeof incidents.getIncident>;
  acknowledgeIncident: Tail<typeof incidents.acknowledgeIncident>;
  closeIncident: Tail<typeof incidents.closeIncident>;
  banIncidentAddress: Tail<typeof incidents.banIncidentAddress>;
  endIncidentSessions: Tail<typeof incidents.endIncidentSessions>;
  banEventAddress: Tail<typeof incidents.banEventAddress>;
  getCorrelationRules: Tail<typeof incidents.getRules>;
  updateCorrelationRules: Tail<typeof incidents.updateRules>;
}

const bind =
  <R extends unknown[], O>(ctx: AuditCtx, fn: (ctx: AuditCtx, principal: P, ...rest: R) => O) =>
  (principal: P, ...rest: R): O =>
    fn(ctx, principal, ...rest);

export function createAuditModule(deps: ModuleDeps): AuditModule {
  const chain = createChainService({ db: deps.db, clock: deps.clock, logger: deps.logger, auditChainKey: deps.config.auditChainKey, installationId: deps.config.installationId });
  const ctx: AuditCtx = { deps, chain };

  deps.jobs.register(SEAL_JOB, async () => {
    const result = await chain.sealPending();
    return { outcome: "completed", safeCounts: { sealed: result.sealed } };
  });
  deps.jobs.register(SWEEP_JOB, async () => {
    const result = await chain.sealPending({ fullScan: true });
    return { outcome: "completed", safeCounts: { sealed: result.sealed } };
  });
  deps.jobs.register(CHECKPOINT_JOB, async () => {
    await chain.sealPending();
    const cp = await integrity.checkpointWithEvent(ctx, "scheduled");
    return { outcome: "completed", safeCounts: { seq: cp.seq } };
  });
  deps.jobs.register<{ exportId?: unknown }>(exportsSvc.EXPORT_JOB, (job) => exportsSvc.generateExport(ctx, job));
  deps.jobs.register(retention.RETENTION_JOB, async () => {
    const run = await retention.runRetention(ctx, { dryRun: false, requestedBy: null });
    return run.status === "completed" ? { outcome: "completed", safeCounts: run.counts } : { outcome: "failed", reasonCode: "RETENTION_FAILED", retryable: true };
  });
  deps.jobs.register(incidents.CORRELATION_JOB, async () => {
    const run = await incidents.runCorrelation(ctx);
    return { outcome: "completed", safeCounts: { events: run.events, findings: run.findings, opened: run.opened, updated: run.updated } };
  });
  deps.jobs.registerSchedule({ name: "security.correlation.minute", type: incidents.CORRELATION_JOB, everyMs: 60_000 });
  deps.jobs.registerSchedule({ name: "audit.chain.seal", type: SEAL_JOB, everyMs: 10_000 });
  deps.jobs.registerSchedule({ name: "audit.chain.sweep", type: SWEEP_JOB, everyMs: 24 * 3_600_000 });
  deps.jobs.registerSchedule({ name: "audit.checkpoint.hourly", type: CHECKPOINT_JOB, everyMs: 3_600_000 });
  deps.jobs.registerSchedule({ name: "audit.retention.daily", type: retention.RETENTION_JOB, everyMs: 24 * 3_600_000 });

  return {
    readEventsAfter: (cursor, limit, upToSeq) => searchSvc.readEventsAfter(ctx, cursor, limit, upToSeq),
    readSealedEventsByIds: (eventIds) => searchSvc.readSealedEventsByIds(ctx, eventIds),
    projectForExternal,
    registerTap: (tap) => {
      if (!isDurableAuditEmitter(deps.audit)) throw new Error("the audit tap needs the durable audit emitter");
      return deps.audit.setTap(tap);
    },
    tapStats: () => (isDurableAuditEmitter(deps.audit) ? deps.audit.tapStats() : null),
    triggerCatalogue: () => TRIGGER_CATALOGUE,
    sealPending: (options) => chain.sealPending(options),
    createSystemCheckpoint: (reason) => integrity.createSystemCheckpoint(ctx, reason),
    verifyChain: (options) => chain.verify(options),

    orderActivity: bind(ctx, orderActivity.listOrderActivity),
    orderStatusHistory: bind(ctx, orderActivity.listOrderStatusHistory),
    search: bind(ctx, searchSvc.search),
    getEvent: bind(ctx, searchSvc.getEvent),
    revealSourceAddress: bind(ctx, searchSvc.revealSourceAddress),
    pivot: bind(ctx, searchSvc.pivot),
    stats: bind(ctx, searchSvc.stats),
    listSavedQueries: bind(ctx, cases.listSavedQueries),
    saveQuery: bind(ctx, cases.saveQuery),
    deleteSavedQuery: bind(ctx, cases.deleteSavedQuery),
    listCases: bind(ctx, cases.listCases),
    getCase: bind(ctx, cases.getCase),
    createCase: bind(ctx, cases.createCase),
    updateCaseStatus: bind(ctx, cases.updateCaseStatus),
    attachEvents: bind(ctx, cases.attachEvents),
    addCaseNote: bind(ctx, cases.addCaseNote),
    requestExport: bind(ctx, exportsSvc.requestExport),
    listExports: bind(ctx, exportsSvc.listExports),
    openExportDownload: bind(ctx, exportsSvc.openExportDownload),
    recordDownloadResult: bind(ctx, exportsSvc.recordDownloadResult),
    integrityStatus: bind(ctx, integrity.integrityStatus),
    verifyIntegrity: bind(ctx, integrity.verifyIntegrity),
    listCheckpoints: bind(ctx, integrity.listCheckpoints),
    createCheckpoint: bind(ctx, integrity.createCheckpointAsAdmin),
    getRetention: bind(ctx, retention.getRetention),
    setRetentionPolicy: bind(ctx, retention.setRetentionPolicy),
    createLegalHold: bind(ctx, retention.createLegalHold),
    releaseLegalHold: bind(ctx, retention.releaseLegalHold),
    runRetention: bind(ctx, retention.runRetentionAsAdmin),
    runCorrelation: () => incidents.runCorrelation(ctx),
    listIncidents: bind(ctx, incidents.listIncidents),
    getIncident: bind(ctx, incidents.getIncident),
    acknowledgeIncident: bind(ctx, incidents.acknowledgeIncident),
    closeIncident: bind(ctx, incidents.closeIncident),
    banIncidentAddress: bind(ctx, incidents.banIncidentAddress),
    endIncidentSessions: bind(ctx, incidents.endIncidentSessions),
    banEventAddress: bind(ctx, incidents.banEventAddress),
    getCorrelationRules: bind(ctx, incidents.getRules),
    updateCorrelationRules: bind(ctx, incidents.updateRules),

    async health(): Promise<ModuleHealth[]> {
      const checkedAt = deps.clock.now();
      const out: ModuleHealth[] = [];
      const audit = deps.audit;
      if (isDurableAuditEmitter(audit)) {
        const s = audit.stats();
        const recentFailure = s.lastRecordFailureAt !== null && checkedAt.getTime() - Date.parse(s.lastRecordFailureAt) < 5 * 60_000;
        out.push({ component: "audit.store", state: recentFailure ? "degraded" : "ok", summary: recentFailure ? "Recent durable audit write failures" : "Durable audit writes succeeding", metrics: { recorded: s.recorded, failures: s.recordFailures }, checkedAt });
        out.push({ component: "audit.notes", state: s.notesDropped > 0 ? "degraded" : "ok", summary: s.notesDropped > 0 ? "Best-effort notes were dropped" : "Best-effort queue healthy", metrics: { queued: s.notesQueued, dropped: s.notesDropped }, checkedAt });
      }
      try {
        const head = await chain.head();
        const backlog = await chain.unsealedBacklog();
        const ageMs = backlog.oldestObservedAt ? checkedAt.getTime() - backlog.oldestObservedAt.getTime() : 0;
        const state = head.lastVerifyOk === false ? "failing" : ageMs > HORIZON_MS ? "degraded" : "ok";
        out.push({
          component: "audit.chain",
          state,
          summary: head.lastVerifyOk === false ? "Last integrity verification found a break" : state === "degraded" ? "Sealing is behind" : "Hash chain current",
          metrics: { head_seq: head.headSeq, unsealed: backlog.count, oldest_unsealed_age_s: Math.round(ageMs / 1000) },
          checkedAt,
        });
      } catch {
        out.push({ component: "audit.chain", state: "failing", summary: "Audit store unreachable", checkedAt });
      }
      return out;
    },
  };
}
