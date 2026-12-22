/**
 * Legacy `/admin/settings/transfer` route: redirects to the unified Configuration tab under `/admin/portable?tab=configuration` (Increment 24 E1).
 */
import { FileCheck2 } from "lucide-react";
import { Redirect } from "wouter";
import { Badge, Callout, DataTable, EmptyState, KeyValueList } from "@/ui";
import type { ImportPreview } from "../model";

const CHANGE_LABEL = { add: "Add", modify: "Change", unchanged: "Unchanged", clear: "Clear" } as const;
const REJECT_LABEL = {
  UNKNOWN_SETTING: "Not recognised by this version",
  NOT_EXPORTABLE: "Cannot be imported",
  INVALID_VALUE: "Invalid value",
  DUPLICATE: "Listed twice",
} as const;

export function ImportPreviewView({ preview }: { preview: ImportPreview }) {
  return (
    <div className="space-y-4">
      {preview.integrity === "checksum-only" ? (
        <Callout tone="warning" title="Not authenticated">
          This file was exported without a passphrase. Its checksum catches accidental damage, but anyone could have edited it. Import it only if you trust where it came from.
        </Callout>
      ) : (
        <Callout tone="success" title="Authenticated">The passphrase verified that this file has not been modified.</Callout>
      )}
      <KeyValueList
        columns={3}
        items={[
          { label: "To add", value: preview.counts.add.toLocaleString() },
          { label: "To change", value: preview.counts.modify.toLocaleString() },
          { label: "Unchanged", value: preview.counts.unchanged.toLocaleString() },
          { label: "Rejected", value: preview.counts.rejected.toLocaleString() },
          { label: "Includes secrets", value: preview.secretsIncluded ? "Yes" : "No" },
        ]}
      />
      <DataTable
        caption="Changes in this file"
        rows={preview.changes.filter((c) => c.change !== "unchanged")}
        rowKey={(c) => c.key}
        empty={<EmptyState icon={FileCheck2} title="Nothing to change" description="Every setting in the file already matches this installation." headingLevel={3} />}
        columns={[
          { key: "key", header: "Setting", primary: true, cell: (c) => <span className="break-all font-mono text-sm">{c.key}</span> },
          { key: "kind", header: "Type", cell: (c) => (c.kind === "secret" ? "Secret" : c.kind === "flag" ? "Feature" : "Value") },
          { key: "change", header: "Change", cell: (c) => <Badge tone={c.change === "clear" ? "warning" : "info"}>{CHANGE_LABEL[c.change]}</Badge> },
        ]}
      />
      {preview.rejected.length > 0 ? (
        <DataTable
          caption="Entries that will be skipped"
          rows={preview.rejected}
          rowKey={(r) => r.key}
          columns={[
            { key: "key", header: "Setting", primary: true, cell: (r) => <span className="break-all font-mono text-sm">{r.key}</span> },
            { key: "reason", header: "Reason", cell: (r) => REJECT_LABEL[r.reason] },
          ]}
        />
      ) : null}
    </div>
  );
}

export default function ConfigTransferPage() {
  return <Redirect to="/admin/portable?tab=configuration" replace />;
}
