CREATE TABLE `finals_review_state` (
	`user_id` text NOT NULL,
	`course` text NOT NULL,
	`question_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`flagged` integer DEFAULT 0 NOT NULL,
	`explicit_flag` integer DEFAULT 0 NOT NULL,
	`missed` integer DEFAULT 0 NOT NULL,
	`due_at` integer,
	`due_from_flag` integer DEFAULT 0 NOT NULL,
	`streak` integer DEFAULT 0 NOT NULL,
	`last_submission_at` integer DEFAULT 0 NOT NULL,
	`last_submission_id` text DEFAULT '' NOT NULL,
	PRIMARY KEY(`user_id`, `course`, `question_id`)
);
--> statement-breakpoint
CREATE INDEX `finals_review_due` ON `finals_review_state` (`user_id`,`course`,`due_at`,`question_id`);--> statement-breakpoint
ALTER TABLE `finals_attempts` ADD `review_synced` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `finals_attempt_review_sync` ON `finals_attempts` (`user_id`,`course`,`review_synced`,`submitted_at`,`id`);