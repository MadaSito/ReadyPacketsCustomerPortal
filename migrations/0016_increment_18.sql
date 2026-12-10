CREATE TABLE `order_file_customer_removals` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`order_id` bigint unsigned NOT NULL,
	`file_id` bigint unsigned NOT NULL,
	`actor_user_id` bigint unsigned NOT NULL,
	`idempotency_key` varchar(80) NOT NULL,
	`external_copy_retained` enum('true','false','unknown') NOT NULL,
	`removed_bytes` bigint unsigned NOT NULL,
	`removed_at` datetime(3) NOT NULL,
	CONSTRAINT `order_file_customer_removals_id` PRIMARY KEY(`id`),
	CONSTRAINT `order_file_customer_removals_public_id_unique` UNIQUE(`public_id`),
	CONSTRAINT `order_file_customer_removals_idem_uq` UNIQUE(`actor_user_id`,`idempotency_key`)
);
--> statement-breakpoint
ALTER TABLE `storage_managed_order_roots` ADD `layout` enum('legacy_name','customer_id') DEFAULT 'legacy_name' NOT NULL;--> statement-breakpoint
ALTER TABLE `storage_managed_order_roots` ADD `previous_root_enc` text;--> statement-breakpoint
ALTER TABLE `storage_managed_order_roots` ADD `layout_switched_at` datetime(3);--> statement-breakpoint
CREATE INDEX `order_file_customer_removals_order_idx` ON `order_file_customer_removals` (`order_id`,`removed_at`);--> statement-breakpoint
CREATE INDEX `order_file_customer_removals_file_idx` ON `order_file_customer_removals` (`file_id`);