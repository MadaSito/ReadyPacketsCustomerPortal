ALTER TABLE `order_questions` MODIFY COLUMN `asked_by_user_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `order_questions` ADD `template_key` varchar(48);--> statement-breakpoint
ALTER TABLE `order_questions` ADD CONSTRAINT `order_questions_template_uq` UNIQUE(`order_id`,`workflow_version_id`,`stage_key`,`template_key`);