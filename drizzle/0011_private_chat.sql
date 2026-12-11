CREATE TABLE `chat_threads` (`id` text PRIMARY KEY NOT NULL, `owner_id` text NOT NULL, `title` text DEFAULT 'New chat' NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, `head_id` text, `revision` integer DEFAULT 0 NOT NULL, `thread_skill_ids` text DEFAULT '[]' NOT NULL, `active_run_id` text);
--> statement-breakpoint
CREATE INDEX `chat_threads_owner_activity` ON `chat_threads` (`owner_id`,`updated_at`);
--> statement-breakpoint
CREATE TABLE `chat_messages` (`id` text PRIMARY KEY NOT NULL, `thread_id` text NOT NULL, `parent_id` text, `role` text NOT NULL, `created_at` integer NOT NULL, `text` text NOT NULL DEFAULT '', `status` text NOT NULL DEFAULT 'complete', `citations` text, `quiz_eligible` integer, `usage` text, `payload` text NOT NULL DEFAULT '{}');
--> statement-breakpoint
CREATE INDEX `chat_messages_thread_order` ON `chat_messages` (`thread_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `chat_messages_parent` ON `chat_messages` (`parent_id`);
--> statement-breakpoint
CREATE TABLE `chat_runs` (`id` text PRIMARY KEY NOT NULL, `thread_id` text NOT NULL, `owner_id` text NOT NULL, `assistant_id` text NOT NULL, `status` text NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, `model` text, `effort` text, `payload` text NOT NULL DEFAULT '{}');
--> statement-breakpoint
CREATE INDEX `chat_runs_thread_activity` ON `chat_runs` (`thread_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `chat_message_reasoning` (`message_id` text PRIMARY KEY NOT NULL, `content` text NOT NULL, `summary` text NOT NULL, `replay` text);
--> statement-breakpoint
CREATE TABLE `chat_attachments` (`id` text PRIMARY KEY NOT NULL, `thread_id` text NOT NULL, `user_id` text NOT NULL, `name` text NOT NULL, `mime_type` text NOT NULL, `size` integer NOT NULL, `object_key` text NOT NULL, `status` text NOT NULL, `extracted_text` text, `created_at` integer NOT NULL);
--> statement-breakpoint
CREATE INDEX `chat_attachments_thread` ON `chat_attachments` (`thread_id`);
--> statement-breakpoint
CREATE TABLE `chat_attachment_chunks` (`id` text PRIMARY KEY NOT NULL, `attachment_id` text NOT NULL, `ordinal` integer NOT NULL, `content` text NOT NULL, `locator` text, UNIQUE (`attachment_id`,`ordinal`));
--> statement-breakpoint
CREATE TABLE `chat_skills` (`id` text PRIMARY KEY NOT NULL, `owner_id` text NOT NULL, `name` text NOT NULL, `slug` text NOT NULL, `description` text NOT NULL, `instructions` text NOT NULL, `updated_at` integer NOT NULL, UNIQUE (`owner_id`,`slug`));
--> statement-breakpoint
CREATE INDEX `chat_skills_owner` ON `chat_skills` (`owner_id`);
--> statement-breakpoint
CREATE TABLE `chat_quizzes` (`id` text PRIMARY KEY NOT NULL, `owner_id` text NOT NULL, `thread_id` text NOT NULL, `message_id` text NOT NULL UNIQUE, `payload` text NOT NULL, `created_at` integer NOT NULL);
--> statement-breakpoint
CREATE TABLE `chat_quiz_attempts` (`id` text PRIMARY KEY NOT NULL, `quiz_id` text NOT NULL, `owner_id` text NOT NULL, `payload` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`quiz_id`,`owner_id`));
--> statement-breakpoint
CREATE TABLE `chat_checkpoints` (`id` text PRIMARY KEY NOT NULL, `thread_id` text NOT NULL, `owner_id` text NOT NULL, `message_id` text NOT NULL, `payload` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`thread_id`,`message_id`));
--> statement-breakpoint
CREATE TABLE `chat_capabilities` (`key` text PRIMARY KEY NOT NULL, `fingerprint` text NOT NULL, `payload` text NOT NULL, `updated_at` integer NOT NULL);
--> statement-breakpoint
CREATE VIRTUAL TABLE chat_search USING fts5(kind UNINDEXED, item_id UNINDEXED, thread_id UNINDEXED, content);
--> statement-breakpoint
CREATE TRIGGER chat_message_index_insert AFTER INSERT ON chat_messages WHEN new.text <> '' BEGIN
  INSERT INTO chat_search(kind,item_id,thread_id,content) VALUES ('message',new.id,new.thread_id,new.text);
END;
--> statement-breakpoint
CREATE TRIGGER chat_message_index_update AFTER UPDATE OF text ON chat_messages WHEN old.text <> new.text BEGIN
  DELETE FROM chat_search WHERE kind='message' AND item_id=old.id;
  INSERT INTO chat_search(kind,item_id,thread_id,content)
    SELECT 'message',new.id,new.thread_id,new.text WHERE new.text <> '';
END;
--> statement-breakpoint
CREATE TRIGGER chat_message_index_delete AFTER DELETE ON chat_messages BEGIN
  DELETE FROM chat_search WHERE kind='message' AND item_id=old.id;
END;
--> statement-breakpoint
CREATE TRIGGER chat_chunk_index_insert AFTER INSERT ON chat_attachment_chunks BEGIN
  INSERT INTO chat_search(kind,item_id,thread_id,content)
    SELECT 'chunk',new.id,thread_id,new.content FROM chat_attachments WHERE id=new.attachment_id;
END;
--> statement-breakpoint
CREATE TRIGGER chat_chunk_index_delete AFTER DELETE ON chat_attachment_chunks BEGIN
  DELETE FROM chat_search WHERE kind='chunk' AND item_id=old.id;
END;
--> statement-breakpoint
CREATE TABLE chat_vector_shards (attachment_id TEXT NOT NULL, model TEXT NOT NULL, ordinal INTEGER NOT NULL, object_key TEXT NOT NULL,
  PRIMARY KEY (attachment_id,model,ordinal));
--> statement-breakpoint
CREATE TRIGGER chat_chunk_index_update AFTER UPDATE OF content ON chat_attachment_chunks WHEN new.content <> old.content BEGIN
  DELETE FROM chat_search WHERE kind='chunk' AND item_id=old.id;
  INSERT INTO chat_search(kind,item_id,thread_id,content)
    SELECT 'chunk',new.id,thread_id,new.content FROM chat_attachments WHERE id=new.attachment_id;
END;
--> statement-breakpoint
CREATE TABLE chat_history_vectors (message_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, model TEXT NOT NULL, "values" BLOB NOT NULL);
--> statement-breakpoint
CREATE INDEX chat_history_vectors_thread ON chat_history_vectors(thread_id, model);
