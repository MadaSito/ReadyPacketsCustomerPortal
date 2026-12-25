import { describe, expect, it } from "vitest";
import { findSiemCatalogueEntry, sanitizeProjectedEvent, type ExternalAuditEvent } from "../siem/index.js";
import { BACKUPS_OUTCOMES as SHARED_OUTCOMES } from "../../../shared/factoryResetOutcomes.js";
import { BACKUPS_OUTCOMES, backupsOutcomeOf, runBackupsOutcome } from "./runner.js";

/** A synthetic completed event as the audit projection hands it to the SIEM sanitiser. */
function completedEvent(attributes: Record<string, unknown>): ExternalAuditEvent {
  return {
    schema_version: "rp.audit/1", event_id: "01JCXX00000000000000000025", chain_seq: 25,
    occurred_at: "2026-12-23T12:00:00.000Z", observed_at: "2026-12-23T12:00:00.001Z",
    severity_text: "WARN", severity_number: 13, category: "system", event_name: "platform.factory_reset.completed",
    action: "transition", outcome: "completed", reason_code: null, service: "readypackets-portal",
    installation_ref: "inst_synthetic", release_ref: "2026.12.23", deployment_profile: "production", origin: "job",
    actor_ref: null, actor_role: "system", resource_type: "factory_reset_run", resource_ref: "res_synthetic",
    source_address_class: null, request_id: null, trace_id: null, span_id: null, correlation_id: null,
    parent_correlation_id: null, job_id: null, package_id: null, import_id: null, delivery_id: null, provider: null,
    duration_ms: null, safe_counts: {}, attributes: attributes as ExternalAuditEvent["attributes"], dropped_attributes: 0,
  } as ExternalAuditEvent;
}

describe("Increment 25 D12: backups_outcome", () => {
  it("is forwarded on platform.factory_reset.completed for every value of the closed enum", () => {
    expect(findSiemCatalogueEntry("platform.factory_reset.completed")!.forwardedAttributes).toContain("backups_outcome");
    for (const value of BACKUPS_OUTCOMES) {
      const out = sanitizeProjectedEvent(completedEvent({ option_backups: true, backups_outcome: value }));
      expect(out.attributes).toMatchObject({ backups_outcome: value });
      expect(out.dropped_attributes).toBe(0);
    }
  });

  it("refuses a value outside the enum", () => {
    for (const value of ["purged", "KEPT", "kept ", "", 1, true]) {
      const out = sanitizeProjectedEvent(completedEvent({ option_backups: true, backups_outcome: value }));
      expect(out.attributes, String(value)).not.toHaveProperty("backups_outcome");
      expect(out.dropped_attributes).toBe(1);
    }
  });

  it("derives the outcome from the request, the installation kind and whether the stage ran", () => {
    const on = { staff: false, backups: true, configuration: false };
    const off = { ...on, backups: false };
    expect(backupsOutcomeOf(off, "native", false)).toBe("kept");
    expect(backupsOutcomeOf(off, "docker", true)).toBe("kept");
    expect(backupsOutcomeOf(on, "docker", true)).toBe("skipped_docker");
    expect(backupsOutcomeOf(on, "native", false)).toBe("to_delete");
    expect(backupsOutcomeOf(on, "native", true)).toBe("deleted");
  });

  it("L-25af: one closed set, shared with the client, includes partly_deleted; the abandoned audit forwards it too", () => {
    expect(BACKUPS_OUTCOMES).toBe(SHARED_OUTCOMES);
    expect([...BACKUPS_OUTCOMES]).toEqual(["kept", "to_delete", "deleted", "partly_deleted", "skipped_docker"]);
    expect(findSiemCatalogueEntry("platform.factory_reset.abandoned")!.forwardedAttributes).toContain("backups_outcome");
  });

  it("L-25af: a run that can no longer run reads partly_deleted only when its backups stage removed archives", () => {
    const on = { backups: true };
    const ended = { backupsStageDone: false, mayStillRun: false };
    expect(runBackupsOutcome(on, "native", { ...ended, removedBackups: 2 })).toBe("partly_deleted");
    expect(runBackupsOutcome(on, "native", { ...ended, removedBackups: 0 })).toBe("kept");
    expect(runBackupsOutcome(on, "native", { backupsStageDone: false, mayStillRun: true, removedBackups: 2 })).toBe("to_delete");
    expect(runBackupsOutcome(on, "native", { backupsStageDone: true, mayStillRun: false, removedBackups: 2 })).toBe("deleted");
    expect(runBackupsOutcome(on, "docker", { ...ended, removedBackups: 0 })).toBe("skipped_docker");
    expect(runBackupsOutcome({ backups: false }, "native", { ...ended, removedBackups: 0 })).toBe("kept");
  });
});
