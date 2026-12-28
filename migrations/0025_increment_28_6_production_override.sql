ALTER TABLE `integration_production_dispatches` ADD `overridden_by_user_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `integration_production_dispatches` ADD `overridden_at` datetime(3);--> statement-breakpoint
ALTER TABLE `integration_production_dispatches` ADD `override_checks` varchar(128);--> statement-breakpoint
ALTER TABLE `integration_production_dispatches` ADD `override_reason_enc` text;