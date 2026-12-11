CREATE TABLE `finals_custom_exams` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`course` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`state` text NOT NULL,
	`updated_at` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`lease` text,
	`lease_until` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `finals_saved_exam_learner` ON `finals_custom_exams` (`user_id`,`course`,`updated_at`);--> statement-breakpoint
ALTER TABLE `finals_attempts` ADD `custom_exam_id` text;--> statement-breakpoint
CREATE INDEX `finals_attempt_saved_exam` ON `finals_attempts` (`custom_exam_id`,`user_id`,`course`,`updated_at`);