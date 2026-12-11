CREATE TABLE chat_upload_sessions (attachment_id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, lease_token TEXT, lease_at INTEGER);
--> statement-breakpoint
CREATE TABLE chat_upload_parts (attachment_id TEXT NOT NULL, part_number INTEGER NOT NULL, etag TEXT NOT NULL, PRIMARY KEY (attachment_id, part_number));
