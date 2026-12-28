CREATE TABLE `order_file_locks` (
	`order_id` bigint unsigned NOT NULL,
	`logical_public_id` char(26) NOT NULL,
	`source` enum('auto_submission','manual') NOT NULL,
	`stage_key` varchar(64),
	`locked_by_user_id` bigint unsigned,
	`locked_at` datetime(3) NOT NULL,
	`version` int unsigned NOT NULL DEFAULT 1,
	CONSTRAINT `order_file_locks_pk` PRIMARY KEY(`order_id`,`logical_public_id`)
);
--> statement-breakpoint
CREATE INDEX `order_file_locks_order_source_idx` ON `order_file_locks` (`order_id`,`source`);