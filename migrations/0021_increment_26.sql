-- PROVISIONAL MIGRATION NUMBER (0021): to be renamed and re-indexed to the next free slot when main merges in (Increment 24 takes 0021 on main first).
-- Increment 26 (W4): phase-level workflow question templates on order_questions. Additive only: nullable template_key, nullable asked_by_user_id (NULL = workflow-applied), and unique index order_questions_template_uq (MySQL allows multiple NULL template_key rows for staff ad-hoc questions).
ALTER TABLE `order_questions` ADD `template_key` varchar(48);--> statement-breakpoint
ALTER TABLE `order_questions` MODIFY COLUMN `asked_by_user_id` bigint unsigned;--> statement-breakpoint
CREATE UNIQUE INDEX `order_questions_template_uq` ON `order_questions` (`order_id`,`workflow_version_id`,`stage_key`,`template_key`);
