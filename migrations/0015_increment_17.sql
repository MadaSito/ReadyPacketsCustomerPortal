CREATE TABLE `assurance_email_codes` (
	`id` bigint unsigned AUTO_INCREMENT NOT NULL,
	`public_id` char(26) NOT NULL,
	`user_id` bigint unsigned NOT NULL,
	`session_id` char(26) NOT NULL,
	`purpose` enum('challenge','step_up') NOT NULL,
	`code_hash` char(64) NOT NULL,
	`mailbox_hash` char(64) NOT NULL,
	`attempts` int unsigned NOT NULL DEFAULT 0,
	`retired_at` datetime(3),
	`expires_at` datetime(3) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
	CONSTRAINT `assurance_email_codes_id` PRIMARY KEY(`id`),
	CONSTRAINT `assurance_email_codes_public_id_unique` UNIQUE(`public_id`)
);
--> statement-breakpoint
ALTER TABLE `user_sessions` ADD `mfa_proof` enum('strong','email');--> statement-breakpoint
ALTER TABLE `user_sessions` ADD `step_up_proof` enum('strong','email');--> statement-breakpoint
ALTER TABLE `users` ADD `mfa_method` enum('authenticator','email','both') DEFAULT 'authenticator' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `mfa_email_capable_since` datetime(3);--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `email_code_failures` int unsigned DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `email_code_locked_until` datetime(3);--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `email_code_send_times` json;--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `email_code_failure_times` json;--> statement-breakpoint
ALTER TABLE `assurance_email_codes` ADD CONSTRAINT `assurance_email_codes_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `ix_assurance_email_code_session` ON `assurance_email_codes` (`user_id`,`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `ix_assurance_email_code_expiry` ON `assurance_email_codes` (`expires_at`);
--> statement-breakpoint
UPDATE `user_sessions` SET `mfa_proof` = 'strong' WHERE `mfa_verified_at` IS NOT NULL AND `mfa_proof` IS NULL;
--> statement-breakpoint
UPDATE `user_sessions` SET `step_up_proof` = 'strong' WHERE `step_up_at` IS NOT NULL AND `step_up_proof` IS NULL;
