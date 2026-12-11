CREATE TABLE `study_artifacts` (
	`id` text NOT NULL,
	`owner` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`title` text NOT NULL,
	`model` text,
	`source_ids` text DEFAULT '[]' NOT NULL,
	`payload` text,
	`error` text,
	PRIMARY KEY(`owner`, `id`)
);
--> statement-breakpoint
CREATE INDEX `study_owner_idx` ON `study_artifacts` (`owner`);--> statement-breakpoint
ALTER TABLE `attempts` ADD `extra` text DEFAULT '{}' NOT NULL;