CREATE TABLE `storage_order_folder_sets` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`order_public_id` char(26) NOT NULL,
	`connection_public_id` char(26) NOT NULL,
	`plan_hash` char(64) NOT NULL,
	`destination_version` int unsigned NOT NULL,
	`state` enum('pending','created','failed','blocked') NOT NULL DEFAULT 'pending',
	`reason_code` varchar(64),
	`folder_count` int unsigned NOT NULL,
	`skipped_invalid` int unsigned NOT NULL,
	`job_public_id` varchar(64),
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	`finished_at` datetime(3),
	CONSTRAINT `storage_order_folder_sets_id` PRIMARY KEY(`id`),
	CONSTRAINT `storage_order_folder_sets_order_conn_uq` UNIQUE(`order_public_id`,`connection_public_id`)
);
