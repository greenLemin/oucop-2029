CREATE INDEX IF NOT EXISTS `finals_ai_admission_expires` ON `finals_ai_admissions` (`expires_at`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `finals_ai_active_expires` ON `finals_ai_active` (`expires_at`);
