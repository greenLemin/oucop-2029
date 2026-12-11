CREATE TABLE `finals_ai_calls` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`pool` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `finals_ai_calls_site_day` ON `finals_ai_calls` (`pool`,`day`);--> statement-breakpoint
CREATE INDEX `finals_ai_calls_learner_day` ON `finals_ai_calls` (`pool`,`day`,`user_id`);--> statement-breakpoint
CREATE TABLE `finals_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`course` text NOT NULL,
	`version` text,
	`title` text NOT NULL,
	`mode` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deadline` integer,
	`submitted_at` integer,
	`score` integer,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `finals_attempt_learner_activity` ON `finals_attempts` (`user_id`,`course`,`updated_at`);--> statement-breakpoint
CREATE INDEX `finals_attempt_learner_submitted` ON `finals_attempts` (`user_id`,`course`,`submitted_at`);--> statement-breakpoint
CREATE TABLE `finals_chats` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`course` text NOT NULL,
	`title` text NOT NULL,
	`updated_at` integer NOT NULL,
	`messages` text DEFAULT '[]' NOT NULL,
	`run_id` text,
	`run_until` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX `finals_chat_learner_activity` ON `finals_chats` (`user_id`,`course`,`updated_at`);