CREATE TABLE `finals_question_corrections` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id` text NOT NULL,
	`course` text NOT NULL,
	`subject` text NOT NULL,
	`question_id` text NOT NULL,
	`previous_revision` text NOT NULL,
	`report_id` text,
	`prior` text NOT NULL,
	`revision` text NOT NULL,
	`proofs` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `finals_question_corrections_id_unique` ON `finals_question_corrections` (`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `finals_question_correction_revision` ON `finals_question_corrections` (`course`,`subject`,`question_id`,`previous_revision`);--> statement-breakpoint
CREATE INDEX `finals_question_current` ON `finals_question_corrections` (`course`,`subject`,`question_id`,`seq`);--> statement-breakpoint
CREATE TABLE `finals_question_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`course` text NOT NULL,
	`subject` text NOT NULL,
	`question_id` text NOT NULL,
	`reporter_id` text NOT NULL,
	`attempt_id` text NOT NULL,
	`based_on` text NOT NULL,
	`category` text NOT NULL,
	`status` text NOT NULL,
	`lease` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`detail` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `finals_question_report_revision` ON `finals_question_reports` (`course`,`subject`,`question_id`,`based_on`);--> statement-breakpoint
CREATE INDEX `finals_question_report_queue` ON `finals_question_reports` (`status`,`updated_at`);