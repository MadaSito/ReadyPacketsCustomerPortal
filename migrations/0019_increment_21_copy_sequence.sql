-- policy_accepted_copies is new in 0017 (same increment, not yet released) and empty at upgrade, so `method` needs no backfill. The new unique index is added before the old one is dropped so the acceptance_id foreign key always has an index.
ALTER TABLE `policy_accepted_copies` ADD `sequence` int unsigned DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `policy_accepted_copies` ADD `method` varchar(32) NOT NULL;--> statement-breakpoint
ALTER TABLE `policy_accepted_copies` ADD CONSTRAINT `cmp_pol_copy_acc_seq_uq` UNIQUE(`acceptance_id`,`sequence`);--> statement-breakpoint
ALTER TABLE `policy_accepted_copies` DROP INDEX `cmp_pol_copy_acc_uq`;