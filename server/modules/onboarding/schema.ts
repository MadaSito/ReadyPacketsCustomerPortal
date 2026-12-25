/**
 * Increment 12 (D1–D5) — Customer Welcome Wizard Drizzle MySQL schema.
 *
 * Owner: integrations maintainer (`server/modules/onboarding/schema.ts`).
 *
 * Tables:
 *  - `onboarding_wizard`: singleton head (`wizard_key = 'customer_welcome'`), `enabled`,
 *    `first_enabled_at`, `current_version_id`, `last_require_repeat_version`, `row_version`.
 *  - `onboarding_wizard_draft`: editable blank-canvas draft (`definition` JSON, `layout` JSON,
 *    `base_version_id`, `updated_by_user_id`, `row_version`).
 *  - `onboarding_wizard_versions`: immutable published versions (`version_number`, `definition`,
 *    `layout`, `definition_sha256`, `change_summary`, `require_repeat`, `published_by_user_id`, `published_at`).
 *  - `onboarding_progress`: per-(user, version) runner state (`state`, `current_step_key`,
 *    `step_results` JSON holding codes, IDs, and timestamps only — zero policy text, zero signer names).
 *
 * All index and foreign-key names are <= 48 characters.
 */
import {
  boolean,
  char,
  foreignKey,
  index,
  int,
  json,
  mysqlEnum,
  mysqlTable,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";
import {
  ONBOARDING_PROGRESS_STATES,
  type OnboardingCanvasLayout,
  type OnboardingDefinition,
  type OnboardingDraftDefinition,
  type OnboardingStepResultRecord,
} from "../../../shared/onboardingWizard.js";
import {
  createdAtColumn,
  idColumn,
  publicIdColumn,
  refColumn,
  updatedAtColumn,
  utcDateTime,
  versionColumn,
} from "../../db/columns.js";
import { users } from "../identity/schema.js";

export const onboardingWizard = mysqlTable(
  "onboarding_wizard",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    wizardKey: varchar("wizard_key", { length: 64 }).notNull(),
    enabled: boolean("enabled").notNull().default(false),
    firstEnabledAt: utcDateTime("first_enabled_at"),
    currentVersionId: refColumn("current_version_id"),
    lastRequireRepeatVersion: int("last_require_repeat_version", { unsigned: true }).notNull().default(0),
    rowVersion: versionColumn("row_version"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [uniqueIndex("onb_wizard_key_uq").on(t.wizardKey)],
);

export const onboardingWizardDraft = mysqlTable(
  "onboarding_wizard_draft",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    wizardId: refColumn("wizard_id").notNull(),
    baseVersionId: refColumn("base_version_id"),
    definition: json("definition").$type<OnboardingDraftDefinition>().notNull(),
    layout: json("layout").$type<OnboardingCanvasLayout>(),
    updatedByUserId: refColumn("updated_by_user_id"),
    rowVersion: versionColumn("row_version"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("onb_wiz_draft_wiz_uq").on(t.wizardId),
    foreignKey({
      name: "onb_wiz_draft_wiz_fk",
      columns: [t.wizardId],
      foreignColumns: [onboardingWizard.id],
    }),
    foreignKey({
      name: "onb_wiz_draft_user_fk",
      columns: [t.updatedByUserId],
      foreignColumns: [users.id],
    }),
  ],
);

/** Immutable — never updated after insert. */
export const onboardingWizardVersions = mysqlTable(
  "onboarding_wizard_versions",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    wizardId: refColumn("wizard_id").notNull(),
    versionNumber: int("version_number", { unsigned: true }).notNull(),
    definition: json("definition").$type<OnboardingDefinition>().notNull(),
    layout: json("layout").$type<OnboardingCanvasLayout>(),
    definitionSha256: char("definition_sha256", { length: 64 }).notNull(),
    changeSummary: varchar("change_summary", { length: 500 }).notNull(),
    requireRepeat: boolean("require_repeat").notNull().default(false),
    publishedByUserId: refColumn("published_by_user_id"),
    publishedAt: utcDateTime("published_at").notNull(),
    createdAt: createdAtColumn(),
  },
  (t) => [
    uniqueIndex("onb_wiz_ver_num_uq").on(t.wizardId, t.versionNumber),
    foreignKey({
      name: "onb_wiz_ver_wiz_fk",
      columns: [t.wizardId],
      foreignColumns: [onboardingWizard.id],
    }),
    foreignKey({
      name: "onb_wiz_ver_user_fk",
      columns: [t.publishedByUserId],
      foreignColumns: [users.id],
    }),
  ],
);

export const onboardingProgress = mysqlTable(
  "onboarding_progress",
  {
    id: idColumn(),
    publicId: publicIdColumn(),
    userId: refColumn("user_id").notNull(),
    versionId: refColumn("version_id").notNull(),
    versionNumber: int("version_number", { unsigned: true }).notNull(),
    state: mysqlEnum("state", ONBOARDING_PROGRESS_STATES).notNull().default("in_progress"),
    currentStepKey: varchar("current_step_key", { length: 48 }),
    stepResults: json("step_results").$type<OnboardingStepResultRecord[]>().notNull(),
    startedAt: utcDateTime("started_at").notNull(),
    completedAt: utcDateTime("completed_at"),
    declinedAt: utcDateTime("declined_at"),
    rowVersion: versionColumn("row_version"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (t) => [
    uniqueIndex("onb_prog_user_ver_uq").on(t.userId, t.versionId),
    index("onb_prog_user_state_ver_idx").on(t.userId, t.state, t.versionNumber),
    index("onb_prog_ver_state_idx").on(t.versionId, t.state),
    foreignKey({
      name: "onb_prog_user_fk",
      columns: [t.userId],
      foreignColumns: [users.id],
    }),
    foreignKey({
      name: "onb_prog_ver_fk",
      columns: [t.versionId],
      foreignColumns: [onboardingWizardVersions.id],
    }),
  ],
);
