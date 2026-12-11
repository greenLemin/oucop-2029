CREATE TABLE `finals_ai_active` (
	`call_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`call_id`, `scope_key`)
);
--> statement-breakpoint
CREATE INDEX `finals_ai_active_scope` ON `finals_ai_active` (`scope_key`,`expires_at`);--> statement-breakpoint
CREATE TABLE `finals_ai_admissions` (
	`call_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`window_start` integer NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`call_id`, `scope_key`)
);
--> statement-breakpoint
CREATE INDEX `finals_ai_admission_scope` ON `finals_ai_admissions` (`scope_key`,`window_start`,`expires_at`);--> statement-breakpoint
CREATE TABLE `finals_builder_canaries` (
	`profile_key` text PRIMARY KEY NOT NULL,
	`model` text NOT NULL,
	`reasoning_profile` text NOT NULL,
	`policy_version` integer NOT NULL,
	`streak` integer DEFAULT 0 NOT NULL,
	`sample_hash` text NOT NULL,
	`last_passed_at` integer,
	`last_failed_at` integer,
	`expires_at` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `finals_guest_steps` (
	`session_hash` text NOT NULL,
	`build_id` text NOT NULL,
	`step_id` text NOT NULL,
	`operation` text NOT NULL,
	`continuation_hash` text NOT NULL,
	`lease_token` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`result_key` text,
	`result_bytes` integer,
	`expires_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`session_hash`, `build_id`, `step_id`)
);
--> statement-breakpoint
CREATE INDEX `finals_guest_step_build` ON `finals_guest_steps` (`session_hash`,`build_id`,`expires_at`);
