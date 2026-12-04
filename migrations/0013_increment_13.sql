CREATE TABLE `storage_order_folder_runs` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`state` enum('running','completed','failed','canceled') NOT NULL DEFAULT 'running',
	`scope` enum('open','all') NOT NULL,
	`cursor_order_id` bigint unsigned NOT NULL DEFAULT 0,
	`upper_order_id` bigint unsigned NOT NULL,
	`scanned` int unsigned NOT NULL DEFAULT 0,
	`staged` int unsigned NOT NULL DEFAULT 0,
	`template_version` int unsigned NOT NULL,
	`requested_by_user_id` bigint unsigned NOT NULL,
	`job_public_id` varchar(64),
	`reason_code` varchar(64),
	`next_order_run_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`finished_at` datetime(3),
	`running_slot` int unsigned GENERATED ALWAYS AS (CASE WHEN state = 'running' THEN 1 ELSE NULL END) STORED,
	CONSTRAINT `storage_order_folder_runs_id` PRIMARY KEY(`id`),
	CONSTRAINT `storage_order_folder_runs_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `storage_order_folder_runs_single_active_uq` UNIQUE(`running_slot`)
);
--> statement-breakpoint
CREATE TABLE `storage_order_folder_templates` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`version` int unsigned NOT NULL DEFAULT 1,
	`template` json NOT NULL,
	`extra_destinations` json NOT NULL,
	`folder_count` int unsigned NOT NULL,
	`created_by_user_id` bigint unsigned NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `storage_order_folder_templates_id` PRIMARY KEY(`id`),
	CONSTRAINT `storage_order_folder_templates_ver_uq` UNIQUE(`version`)
);
--> statement-breakpoint
CREATE INDEX `storage_order_folder_sets_state_idx` ON `storage_order_folder_sets` (`state`,`id`);