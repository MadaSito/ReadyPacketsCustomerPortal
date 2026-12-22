-- PROVISIONAL MIGRATION NUMBER (0021) — Increment 26 (W4: workflow-defined phase questions).
-- Kept contiguous on feat/increment-26-workflow-cleanup for deploy/check-migration-bundle.mjs.
-- Renamed and re-indexed to the next free slot when main merges in (increment 24 takes 0021 on main first).
ALTER TABLE `order_questions` MODIFY COLUMN `asked_by_user_id` bigint unsigned;--> statement-breakpoint
ALTER TABLE `order_questions` ADD `template_key` varchar(48);--> statement-breakpoint
ALTER TABLE `order_questions` ADD CONSTRAINT `order_questions_template_uq` UNIQUE(`order_id`,`workflow_version_id`,`stage_key`,`template_key`);