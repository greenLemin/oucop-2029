create schema study;
set search_path=study;
CREATE TABLE attempts (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	version text NOT NULL,
	started_at bigint NOT NULL,
	deadline bigint,
	revision bigint DEFAULT 0 NOT NULL,
	answers text DEFAULT '{}' NOT NULL,
	flags text DEFAULT '[]' NOT NULL,
	result text
);
CREATE INDEX attempts_user_idx ON attempts (user_id);
CREATE TABLE study_artifacts (
	id text NOT NULL,
	owner text NOT NULL,
	kind text NOT NULL,
	status text NOT NULL,
	created_at bigint NOT NULL,
	title text NOT NULL,
	model text,
	source_ids text DEFAULT '[]' NOT NULL,
	payload text,
	error text,
	PRIMARY KEY(owner, id)
);
CREATE INDEX study_owner_idx ON study_artifacts (owner);
ALTER TABLE attempts ADD extra text DEFAULT '{}' NOT NULL;
CREATE TABLE explanation_quota (
	user_id text PRIMARY KEY NOT NULL,
	requested_at text NOT NULL
);
CREATE TABLE guided_quota (
	owner text NOT NULL,
	day text NOT NULL,
	count bigint NOT NULL,
	PRIMARY KEY(owner, day)
);
CREATE TABLE guided_sessions (
	id text PRIMARY KEY NOT NULL,
	owner text NOT NULL,
	updated_at bigint NOT NULL,
	finished bigint DEFAULT 0 NOT NULL,
	revision bigint DEFAULT 0 NOT NULL,
	state text NOT NULL,
	lease text,
	lease_until bigint DEFAULT 0 NOT NULL
);
CREATE INDEX guided_owner_activity_idx ON guided_sessions (owner,updated_at);
CREATE TABLE finals_ai_calls (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	day text NOT NULL,
	pool text NOT NULL
);
CREATE INDEX finals_ai_calls_site_day ON finals_ai_calls (pool,day);
CREATE INDEX finals_ai_calls_learner_day ON finals_ai_calls (pool,day,user_id);
CREATE TABLE finals_attempts (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	course text NOT NULL,
	version text,
	title text NOT NULL,
	mode text NOT NULL,
	created_at bigint NOT NULL,
	updated_at bigint NOT NULL,
	deadline bigint,
	submitted_at bigint,
	score bigint,
	revision bigint DEFAULT 0 NOT NULL,
	state text NOT NULL
);
CREATE INDEX finals_attempt_learner_activity ON finals_attempts (user_id,course,updated_at);
CREATE INDEX finals_attempt_learner_submitted ON finals_attempts (user_id,course,submitted_at);
CREATE TABLE finals_chats (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	course text NOT NULL,
	title text NOT NULL,
	updated_at bigint NOT NULL,
	messages text DEFAULT '[]' NOT NULL,
	run_id text,
	run_until bigint DEFAULT 0 NOT NULL
);
CREATE INDEX finals_chat_learner_activity ON finals_chats (user_id,course,updated_at);
CREATE TABLE finals_custom_exams (
	id text PRIMARY KEY NOT NULL,
	user_id text NOT NULL,
	course text NOT NULL,
	title text NOT NULL,
	status text NOT NULL,
	state text NOT NULL,
	updated_at bigint NOT NULL,
	revision bigint DEFAULT 0 NOT NULL,
	lease text,
	lease_until bigint DEFAULT 0 NOT NULL
);
CREATE INDEX finals_saved_exam_learner ON finals_custom_exams (user_id,course,updated_at);
ALTER TABLE finals_attempts ADD custom_exam_id text;
CREATE INDEX finals_attempt_saved_exam ON finals_attempts (custom_exam_id,user_id,course,updated_at);
CREATE TABLE finals_question_corrections (
	seq bigserial PRIMARY KEY NOT NULL,
	id text NOT NULL,
	course text NOT NULL,
	subject text NOT NULL,
	question_id text NOT NULL,
	previous_revision text NOT NULL,
	report_id text,
	prior text NOT NULL,
	revision text NOT NULL,
	proofs text NOT NULL,
	created_at bigint NOT NULL
);
CREATE UNIQUE INDEX finals_question_corrections_id_unique ON finals_question_corrections (id);
CREATE UNIQUE INDEX finals_question_correction_revision ON finals_question_corrections (course,subject,question_id,previous_revision);
CREATE INDEX finals_question_current ON finals_question_corrections (course,subject,question_id,seq);
CREATE TABLE finals_question_reports (
	id text PRIMARY KEY NOT NULL,
	course text NOT NULL,
	subject text NOT NULL,
	question_id text NOT NULL,
	reporter_id text NOT NULL,
	attempt_id text NOT NULL,
	based_on text NOT NULL,
	category text NOT NULL,
	status text NOT NULL,
	lease text,
	lease_until bigint DEFAULT 0 NOT NULL,
	detail text,
	created_at bigint NOT NULL,
	updated_at bigint NOT NULL
);
CREATE UNIQUE INDEX finals_question_report_revision ON finals_question_reports (course,subject,question_id,based_on);
CREATE INDEX finals_question_report_queue ON finals_question_reports (status,updated_at);
CREATE TABLE finals_review_state (
	user_id text NOT NULL,
	course text NOT NULL,
	question_id text NOT NULL,
	attempt_id text NOT NULL,
	flagged bigint DEFAULT 0 NOT NULL,
	explicit_flag bigint DEFAULT 0 NOT NULL,
	missed bigint DEFAULT 0 NOT NULL,
	due_at bigint,
	due_from_flag bigint DEFAULT 0 NOT NULL,
	streak bigint DEFAULT 0 NOT NULL,
	last_submission_at bigint DEFAULT 0 NOT NULL,
	last_submission_id text DEFAULT '' NOT NULL,
	PRIMARY KEY(user_id, course, question_id)
);
CREATE INDEX finals_review_due ON finals_review_state (user_id,course,due_at,question_id);
ALTER TABLE finals_attempts ADD review_synced bigint DEFAULT 0 NOT NULL;
CREATE INDEX finals_attempt_review_sync ON finals_attempts (user_id,course,review_synced,submitted_at,id);
CREATE TABLE finals_ai_active (
	call_id text NOT NULL,
	scope_key text NOT NULL,
	expires_at bigint NOT NULL,
	PRIMARY KEY(call_id, scope_key)
);
CREATE INDEX finals_ai_active_scope ON finals_ai_active (scope_key,expires_at);
CREATE TABLE finals_ai_admissions (
	call_id text NOT NULL,
	scope_key text NOT NULL,
	window_start bigint NOT NULL,
	expires_at bigint NOT NULL,
	PRIMARY KEY(call_id, scope_key)
);
CREATE INDEX finals_ai_admission_scope ON finals_ai_admissions (scope_key,window_start,expires_at);
CREATE TABLE finals_builder_canaries (
	profile_key text PRIMARY KEY NOT NULL,
	model text NOT NULL,
	reasoning_profile text NOT NULL,
	policy_version bigint NOT NULL,
	streak bigint DEFAULT 0 NOT NULL,
	sample_hash text NOT NULL,
	last_passed_at bigint,
	last_failed_at bigint,
	expires_at bigint DEFAULT 0 NOT NULL,
	updated_at bigint NOT NULL
);
CREATE TABLE finals_guest_steps (
	session_hash text NOT NULL,
	build_id text NOT NULL,
	step_id text NOT NULL,
	operation text NOT NULL,
	continuation_hash text NOT NULL,
	lease_token text,
	lease_until bigint DEFAULT 0 NOT NULL,
	result_key text,
	result_bytes bigint,
	expires_at bigint NOT NULL,
	updated_at bigint NOT NULL,
	PRIMARY KEY(session_hash, build_id, step_id)
);
CREATE INDEX finals_guest_step_build ON finals_guest_steps (session_hash,build_id,expires_at);
CREATE INDEX finals_ai_calls_day ON finals_ai_calls (day);
CREATE UNIQUE INDEX finals_guest_step_continuation ON finals_guest_steps (session_hash,build_id,continuation_hash);
CREATE TABLE chat_threads (id text PRIMARY KEY NOT NULL, owner_id text NOT NULL, title text DEFAULT 'New chat' NOT NULL, created_at bigint NOT NULL, updated_at bigint NOT NULL, head_id text, revision bigint DEFAULT 0 NOT NULL, thread_skill_ids text DEFAULT '[]' NOT NULL, active_run_id text);
CREATE INDEX chat_threads_owner_activity ON chat_threads (owner_id,updated_at);
CREATE TABLE chat_messages (id text PRIMARY KEY NOT NULL, thread_id text NOT NULL, parent_id text, role text NOT NULL, created_at bigint NOT NULL, text text NOT NULL DEFAULT '', status text NOT NULL DEFAULT 'complete', citations text, quiz_eligible bigint, usage text, payload text NOT NULL DEFAULT '{}');
CREATE INDEX chat_messages_thread_order ON chat_messages (thread_id,created_at);
CREATE INDEX chat_messages_parent ON chat_messages (parent_id);
CREATE TABLE chat_runs (id text PRIMARY KEY NOT NULL, thread_id text NOT NULL, owner_id text NOT NULL, assistant_id text NOT NULL, status text NOT NULL, created_at bigint NOT NULL, updated_at bigint NOT NULL, model text, effort text, payload text NOT NULL DEFAULT '{}');
CREATE INDEX chat_runs_thread_activity ON chat_runs (thread_id,created_at);
CREATE TABLE chat_message_reasoning (message_id text PRIMARY KEY NOT NULL, content text NOT NULL, summary text NOT NULL, replay text);
CREATE TABLE chat_attachments (id text PRIMARY KEY NOT NULL, thread_id text NOT NULL, user_id text NOT NULL, name text NOT NULL, mime_type text NOT NULL, size bigint NOT NULL, object_key text NOT NULL, status text NOT NULL, extracted_text text, created_at bigint NOT NULL);
CREATE INDEX chat_attachments_thread ON chat_attachments (thread_id);
CREATE TABLE chat_attachment_chunks (id text PRIMARY KEY NOT NULL, attachment_id text NOT NULL, ordinal bigint NOT NULL, content text NOT NULL, locator text, UNIQUE (attachment_id,ordinal));
CREATE TABLE chat_skills (id text PRIMARY KEY NOT NULL, owner_id text NOT NULL, name text NOT NULL, slug text NOT NULL, description text NOT NULL, instructions text NOT NULL, updated_at bigint NOT NULL, UNIQUE (owner_id,slug));
CREATE INDEX chat_skills_owner ON chat_skills (owner_id);
CREATE TABLE chat_quizzes (id text PRIMARY KEY NOT NULL, owner_id text NOT NULL, thread_id text NOT NULL, message_id text NOT NULL UNIQUE, payload text NOT NULL, created_at bigint NOT NULL);
CREATE TABLE chat_quiz_attempts (id text PRIMARY KEY NOT NULL, quiz_id text NOT NULL, owner_id text NOT NULL, payload text NOT NULL, created_at bigint NOT NULL, UNIQUE (quiz_id,owner_id));
CREATE TABLE chat_checkpoints (id text PRIMARY KEY NOT NULL, thread_id text NOT NULL, owner_id text NOT NULL, message_id text NOT NULL, payload text NOT NULL, created_at bigint NOT NULL, UNIQUE (thread_id,message_id));
CREATE TABLE chat_capabilities (key text PRIMARY KEY NOT NULL, fingerprint text NOT NULL, payload text NOT NULL, updated_at bigint NOT NULL);
CREATE TABLE chat_vector_shards (attachment_id TEXT NOT NULL, model TEXT NOT NULL, ordinal bigint NOT NULL, object_key TEXT NOT NULL,
  PRIMARY KEY (attachment_id,model,ordinal));
CREATE TABLE chat_history_vectors (message_id TEXT PRIMARY KEY NOT NULL, thread_id TEXT NOT NULL, model TEXT NOT NULL, "values" jsonb NOT NULL);
CREATE INDEX chat_history_vectors_thread ON chat_history_vectors(thread_id, model);
CREATE TABLE chat_upload_sessions (attachment_id TEXT PRIMARY KEY, upload_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', created_at bigint NOT NULL, lease_token TEXT, lease_at bigint);
CREATE TABLE chat_upload_parts (attachment_id TEXT NOT NULL, part_number bigint NOT NULL, etag TEXT NOT NULL, PRIMARY KEY (attachment_id, part_number));
CREATE TABLE IF NOT EXISTS finals_study_items (
  user_id TEXT NOT NULL, course TEXT NOT NULL, id TEXT NOT NULL,
  payload TEXT NOT NULL, updated_at bigint NOT NULL,
  PRIMARY KEY(user_id,course,id)
);
CREATE TABLE IF NOT EXISTS finals_report_snapshots (report_id TEXT PRIMARY KEY NOT NULL, item TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS finals_report_proposals (report_id TEXT PRIMARY KEY NOT NULL, proposal TEXT NOT NULL, created_at bigint NOT NULL);
ALTER TABLE chat_threads ADD COLUMN pinned bigint NOT NULL DEFAULT 0;
create view chat_search as
select 'message' kind,id item_id,thread_id,text content from chat_messages
union all select 'chunk',c.id,a.thread_id,c.content from chat_attachment_chunks c join chat_attachments a on a.id=c.attachment_id;
grant usage on schema study to service_role;
grant select,insert,update,delete on all tables in schema study to service_role;
grant usage on all sequences in schema study to service_role;
