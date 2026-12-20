CREATE TABLE `order_file_customer_versions` (
	`logical_public_id` char(26) NOT NULL,
	`order_id` bigint unsigned NOT NULL,
	`file_id` bigint unsigned NOT NULL,
	`set_by_user_id` bigint unsigned NOT NULL,
	`set_at` datetime(3) NOT NULL,
	`version` int unsigned NOT NULL DEFAULT 1,
	CONSTRAINT `order_file_customer_versions_logical_public_id` PRIMARY KEY(`logical_public_id`)
);
--> statement-breakpoint
CREATE TABLE `policy_accepted_copies` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`acceptance_id` bigint unsigned NOT NULL,
	`policy_version_id` bigint unsigned NOT NULL,
	`source_content_hash` char(64) NOT NULL,
	`stamp_format` int unsigned NOT NULL,
	`copy_enc` mediumtext,
	`copy_mac` varchar(64) NOT NULL,
	`erased_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `policy_accepted_copies_id` PRIMARY KEY(`id`),
	CONSTRAINT `policy_accepted_copies_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `cmp_pol_copy_acc_uq` UNIQUE(`acceptance_id`)
);
--> statement-breakpoint
ALTER TABLE `order_workflow_drafts` ADD `restored_from_version_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `orders` ADD `customer_started_at` datetime(3);--> statement-breakpoint
ALTER TABLE `policy_documents` ADD `stamp_accepted_copy` boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `policy_accepted_copies` ADD CONSTRAINT `cmp_pol_copy_acc_fk` FOREIGN KEY (`acceptance_id`) REFERENCES `policy_acceptances`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `policy_accepted_copies` ADD CONSTRAINT `cmp_pol_copy_ver_fk` FOREIGN KEY (`policy_version_id`) REFERENCES `policy_versions`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `order_file_customer_versions_order_idx` ON `order_file_customer_versions` (`order_id`);--> statement-breakpoint
CREATE INDEX `order_file_customer_versions_file_idx` ON `order_file_customer_versions` (`file_id`);