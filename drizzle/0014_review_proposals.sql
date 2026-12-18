CREATE TABLE IF NOT EXISTS finals_report_snapshots (report_id TEXT PRIMARY KEY NOT NULL, item TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS finals_report_proposals (report_id TEXT PRIMARY KEY NOT NULL, proposal TEXT NOT NULL, created_at INTEGER NOT NULL);
