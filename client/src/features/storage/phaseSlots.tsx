import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { isStageOrderFileFolderTemplate } from "@shared/orderFileFolder";
import { DEFAULT_STAGE_FOLDERS, STAGE_FILE_SYNC_ROLES } from "@shared/orderStageFileSync";
import { useTRPC } from "@/lib/trpc";
import { Field, Input, Select, Switch } from "@/ui";
import type { PhaseFileSyncSlotValue, PhaseSlotProps } from "@/ui/phases/slotTypes";

/** Increment 11 D4 / Increment 26 S1: enabled phase folders are created up front and never deleted. */
export const PHASE_FOLDERS_CREATED_HINT =
  "Enabled Document and Audio folders are created for each order as soon as the order is saved, if they do not exist yet. They are never deleted. Default folders in Storage still apply to customer and order root folders; these switches control only this phase's Document and Audio subfolders.";

type StageFoldersWithToggles = PhaseFileSyncSlotValue["folders"] & {
  createDocuments?: boolean;
  createAudio?: boolean;
};

const labels = { originals: "Originals", conversionStaging: "Conversion staging", intakeDelivery: "Intake delivery" };

const FOLDER_META = {
  documents: {
    label: "Document folder",
    toggleLabel: "Create the Document folder for each order",
    toggleKey: "createDocuments" as const,
  },
  audio: {
    label: "Audio folder",
    toggleLabel: "Create the Audio folder for each order",
    toggleKey: "createAudio" as const,
  },
};

export function PhaseFileSyncSlot({ value, onChange, stageKey, stageLabel, idPrefix, disabled, errors }: PhaseSlotProps<PhaseFileSyncSlotValue>) {
  const trpc = useTRPC();
  const targets = useQuery(trpc.storage.fileSync.listTargets.queryOptions(undefined, { staleTime: 30_000 }));
  const options = targets.data ?? [];
  const folders = value.folders as StageFoldersWithToggles;
  const phaseSuffix = stageLabel?.trim() || stageKey?.trim();

  const setCreateFlag = (toggleKey: "createDocuments" | "createAudio", enabled: boolean) => {
    const nextFolders: StageFoldersWithToggles = { ...folders };
    if (enabled) delete nextFolders[toggleKey];
    else nextFolders[toggleKey] = false;
    onChange({ ...value, folders: nextFolders });
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <p className="text-sm text-muted">
        Copies go one way from the portal to approved Microsoft 365 destinations. Folder paths start below the frozen customer and order folders.
        Intake delivery receives only customer-visible files that passed portal upload checks and verified audio conversions.
        Staff-only files and audio awaiting conversion go only to Originals.
      </p>
      <p className="text-sm text-muted" data-rp-phase-folder-hint="">{PHASE_FOLDERS_CREATED_HINT}</p>
      {errors[""] ? <p role="alert" className="text-sm text-danger">{errors[""]}</p> : null}
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        {(["documents", "audio"] as const).map((key) => {
          const meta = FOLDER_META[key];
          const createEnabled = folders[meta.toggleKey] !== false;
          const text = folders[key] ?? "";
          const template = text || DEFAULT_STAGE_FOLDERS[key];
          const preview = template.replaceAll("{phase_key}", stageKey || "phase-key");
          const error = errors[`folders.${key}`] ?? (isStageOrderFileFolderTemplate(template) ? undefined : "Use a safe relative phase folder.");
          return (
            <div key={key} className="flex min-w-0 flex-col gap-2 rounded-[var(--radius-control)] border border-line bg-surface-soft/50 p-3">
              <Switch
                id={`${idPrefix}-${meta.toggleKey}`}
                checked={createEnabled}
                disabled={disabled}
                onCheckedChange={(checked) => setCreateFlag(meta.toggleKey, checked)}
                label={
                  <>
                    {meta.toggleLabel}
                    {phaseSuffix ? (
                      <>
                        {" "}
                        <span className="sr-only">{`for ${phaseSuffix}`}</span>
                      </>
                    ) : null}
                  </>
                }
                description={createEnabled ? "Created automatically when an order is saved." : "Not created automatically for new orders."}
              />
              <Field
                id={`${idPrefix}-${key}`}
                label={meta.label}
                error={error}
                hint={<span className="break-all">Example: {preview}</span>}
              >
                <Input
                  disabled={disabled || !createEnabled}
                  value={text}
                  maxLength={400}
                  placeholder={DEFAULT_STAGE_FOLDERS[key]}
                  onBlur={() => {
                    if (!text) onChange({ ...value, folders: { ...folders, [key]: DEFAULT_STAGE_FOLDERS[key] } });
                  }}
                  onChange={(event) => onChange({ ...value, folders: { ...folders, [key]: event.currentTarget.value } })}
                />
              </Field>
            </div>
          );
        })}
      </div>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2" data-rp-file-sync-targets="">
        {STAGE_FILE_SYNC_ROLES.map((role) => {
          const chosen = value.fileSync[role];
          const unavailable = !!chosen && !options.some((option) => option.publicId === chosen);
          return (
            <Field key={role} id={`${idPrefix}-${role}`} label={labels[role]} error={errors[`fileSync.${role}`]}>
              <Select value={chosen ?? ""} disabled={disabled}
                options={[
                  { value: "", label: "Do not transfer" },
                  ...(unavailable ? [{ value: chosen, label: targets.isPending ? "Checking selected destination…" : "Previously selected destination (unavailable)" }] : []),
                  ...options.map((option) => ({ value: option.publicId, label: option.label })),
                ]}
                onChange={(event) => onChange({ ...value, fileSync: { ...value.fileSync, [role]: event.currentTarget.value || null } })} />
            </Field>
          );
        })}
      </div>
      {targets.isError ? <p role="status" className="text-sm text-muted">Approved destinations could not be loaded. <button type="button" className="underline" onClick={() => void targets.refetch()}>Try again</button></p> : null}
      {targets.isSuccess && !options.length ? (
        <p className="text-sm text-muted">No destinations are approved yet. <Link href="/admin/storage/file-sync" className="underline">Set up Microsoft 365 file sync</Link>.</p>
      ) : null}
    </div>
  );
}
