ALTER TABLE `order_status_catalog` ADD COLUMN `color` varchar(16) NULL AFTER `tone`;--> statement-breakpoint
ALTER TABLE `order_stage_progress`
  ADD COLUMN `ack_source` varchar(16) NULL AFTER `ack_by_user_id`,
  ADD COLUMN `ack_policy_acceptance_public_id` char(26) NULL AFTER `ack_source`,
  ADD COLUMN `ack_policy_version` int unsigned NULL AFTER `ack_policy_acceptance_public_id`;--> statement-breakpoint
ALTER TABLE `order_policy_acceptances` ADD COLUMN `stage_key` varchar(48) NULL AFTER `gate_key`;
