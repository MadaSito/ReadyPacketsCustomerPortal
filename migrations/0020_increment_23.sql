-- Increment 23: customers choose / change their own sign-in verification method. Additive only: every new column is nullable with no default, so existing users and sessions keep today's behaviour (NULL = has its method, no pending change, no cooling). The e-mail code purpose enum only gains a value.
ALTER TABLE `assurance_email_codes` MODIFY COLUMN `purpose` enum('challenge','step_up','method_change') NOT NULL;--> statement-breakpoint
ALTER TABLE `user_sessions` ADD `step_up_factor` enum('totp','passkey','recovery_code','email_code');--> statement-breakpoint
ALTER TABLE `user_sessions` ADD `mfa_pending_kind` enum('first_choice','self_change');--> statement-breakpoint
ALTER TABLE `user_sessions` ADD `mfa_pending_method` enum('authenticator','email','both');--> statement-breakpoint
ALTER TABLE `users` ADD `mfa_choice_pending_since` datetime(3);--> statement-breakpoint
ALTER TABLE `users` ADD `mfa_change_cooling_until` datetime(3);--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `mfa_self_change_times` json;--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `mfa_method_changed_at` datetime(3);--> statement-breakpoint
ALTER TABLE `assurance_accounts` ADD `mfa_method_change_source` enum('self_service','administrator','first_sign_in');--> statement-breakpoint
ALTER TABLE `user_sessions` ADD CONSTRAINT `user_sessions_mfa_pending_ck` CHECK ((`mfa_pending_kind` IS NULL) = (`mfa_pending_method` IS NULL));