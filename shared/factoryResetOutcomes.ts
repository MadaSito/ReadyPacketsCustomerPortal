/**
 * Increment 25 (D12, L-25af): what the backups option of a factory reset actually did or will do, as one closed set
 * shared by the server (run view `effectiveOptions.backups`, the completed and abandoned audit `backups_outcome`, the
 * audit projection vocabulary) and the client (labels).
 *
 * - `kept`: nothing was or will be deleted (the option was off; or the run was cancelled or expired, which happens
 *   only before it starts; or it was abandoned before its backups stage removed any archive).
 * - `to_delete`: the backups stage has not finished and the run can still continue.
 * - `deleted`: the backups stage completed.
 * - `partly_deleted`: the run was abandoned (by an administrator or by the host release) after its backups stage
 *   removed some archives but before it finished. Cancel and expiry apply only to a run that never started, so they
 *   never lead here.
 * - `skipped_docker`: a Docker installation keeps no portal backups, so the option could not be carried out.
 */
export const BACKUPS_OUTCOMES = ["kept", "to_delete", "deleted", "partly_deleted", "skipped_docker"] as const;
export type BackupsOutcome = (typeof BACKUPS_OUTCOMES)[number];
