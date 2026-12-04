CREATE TABLE `policy_declines` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`document_id` bigint unsigned NOT NULL,
	`policy_version_id` bigint unsigned NOT NULL,
	`wizard_version` int unsigned NOT NULL DEFAULT 0,
	`version_content_hash` char(64) NOT NULL,
	`context` enum('onboarding','portal_enforcement') NOT NULL DEFAULT 'onboarding',
	`session_ended` boolean NOT NULL DEFAULT false,
	`request_id` varchar(64) NOT NULL,
	`source_address_pseudonym` varchar(64),
	`declined_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `policy_declines_id` PRIMARY KEY(`id`),
	CONSTRAINT `policy_declines_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `cmp_pol_dec_usr_ver_wiz_uq` UNIQUE(`user_id`,`policy_version_id`,`wizard_version`)
);
--> statement-breakpoint
CREATE TABLE `onboarding_progress` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`version_id` bigint unsigned NOT NULL,
	`version_number` int unsigned NOT NULL,
	`state` enum('in_progress','completed','declined') NOT NULL DEFAULT 'in_progress',
	`current_step_key` varchar(48),
	`step_results` json NOT NULL,
	`started_at` datetime(3) NOT NULL,
	`completed_at` datetime(3),
	`declined_at` datetime(3),
	`row_version` int unsigned NOT NULL DEFAULT 1,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `onboarding_progress_id` PRIMARY KEY(`id`),
	CONSTRAINT `onboarding_progress_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `onb_prog_user_ver_uq` UNIQUE(`user_id`,`version_id`)
);
--> statement-breakpoint
CREATE TABLE `onboarding_wizard` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`wizard_key` varchar(64) NOT NULL,
	`enabled` boolean NOT NULL DEFAULT false,
	`first_enabled_at` datetime(3),
	`current_version_id` bigint unsigned,
	`last_require_repeat_version` int unsigned NOT NULL DEFAULT 0,
	`row_version` int unsigned NOT NULL DEFAULT 1,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `onboarding_wizard_id` PRIMARY KEY(`id`),
	CONSTRAINT `onboarding_wizard_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `onb_wizard_key_uq` UNIQUE(`wizard_key`)
);
--> statement-breakpoint
CREATE TABLE `onboarding_wizard_draft` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`wizard_id` bigint unsigned NOT NULL,
	`base_version_id` bigint unsigned,
	`definition` json NOT NULL,
	`layout` json,
	`updated_by_user_id` bigint unsigned,
	`row_version` int unsigned NOT NULL DEFAULT 1,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `onboarding_wizard_draft_id` PRIMARY KEY(`id`),
	CONSTRAINT `onboarding_wizard_draft_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `onb_wiz_draft_wiz_uq` UNIQUE(`wizard_id`)
);
--> statement-breakpoint
CREATE TABLE `onboarding_wizard_versions` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`wizard_id` bigint unsigned NOT NULL,
	`version_number` int unsigned NOT NULL,
	`definition` json NOT NULL,
	`layout` json,
	`definition_sha256` char(64) NOT NULL,
	`change_summary` varchar(500) NOT NULL,
	`require_repeat` boolean NOT NULL DEFAULT false,
	`published_by_user_id` bigint unsigned,
	`published_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `onboarding_wizard_versions_id` PRIMARY KEY(`id`),
	CONSTRAINT `onboarding_wizard_versions_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `onb_wiz_ver_num_uq` UNIQUE(`wizard_id`,`version_number`)
);
--> statement-breakpoint
ALTER TABLE `policy_acceptances` MODIFY COLUMN `context` enum('registration','portal','checkout','onboarding');--> statement-breakpoint
ALTER TABLE `operational_alerts` MODIFY COLUMN `source` enum('stage_bundle','completion_job','automation','webhook','graph','file_sync','payment','certificate','attention','trash','onboarding') NOT NULL;--> statement-breakpoint
ALTER TABLE `policy_documents` ADD `kind` enum('standard','custom_acceptance') DEFAULT 'standard' NOT NULL;--> statement-breakpoint
ALTER TABLE `policy_declines` ADD CONSTRAINT `cmp_pol_dec_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `policy_declines` ADD CONSTRAINT `cmp_pol_dec_doc_fk` FOREIGN KEY (`document_id`) REFERENCES `policy_documents`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `policy_declines` ADD CONSTRAINT `cmp_pol_dec_ver_fk` FOREIGN KEY (`policy_version_id`) REFERENCES `policy_versions`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_progress` ADD CONSTRAINT `onb_prog_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_progress` ADD CONSTRAINT `onb_prog_ver_fk` FOREIGN KEY (`version_id`) REFERENCES `onboarding_wizard_versions`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_wizard_draft` ADD CONSTRAINT `onb_wiz_draft_wiz_fk` FOREIGN KEY (`wizard_id`) REFERENCES `onboarding_wizard`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_wizard_draft` ADD CONSTRAINT `onb_wiz_draft_user_fk` FOREIGN KEY (`updated_by_user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_wizard_versions` ADD CONSTRAINT `onb_wiz_ver_wiz_fk` FOREIGN KEY (`wizard_id`) REFERENCES `onboarding_wizard`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `onboarding_wizard_versions` ADD CONSTRAINT `onb_wiz_ver_user_fk` FOREIGN KEY (`published_by_user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `cmp_pol_dec_time_pub_idx` ON `policy_declines` (`declined_at`,`public_id`);--> statement-breakpoint
CREATE INDEX `onb_prog_user_state_ver_idx` ON `onboarding_progress` (`user_id`,`state`,`version_number`);--> statement-breakpoint
CREATE INDEX `onb_prog_ver_state_idx` ON `onboarding_progress` (`version_id`,`state`);