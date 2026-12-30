-- Persistent admin content audit log, corpus revision history, and actor attribution
-- on study.finals_question_corrections. Strictly additive; does not alter public.replace_corpus.

create table if not exists public.admin_content_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id text not null,
  action text not null,
  course_id text,
  target_id text,
  previous_revision text,
  new_revision text,
  status text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_content_audit_log_created_at_idx
  on public.admin_content_audit_log (created_at desc, id desc);

create index if not exists admin_content_audit_log_course_created_at_idx
  on public.admin_content_audit_log (course_id, created_at desc, id desc)
  where course_id is not null;

alter table public.admin_content_audit_log enable row level security;
revoke all on table public.admin_content_audit_log from public, anon, authenticated;
grant select, insert on table public.admin_content_audit_log to service_role;

create table if not exists public.course_corpus_revisions (
  id uuid primary key default gen_random_uuid(),
  course_id text not null,
  revision text not null,
  previous_revision text,
  manifest text not null,
  snapshot_key text not null,
  documents_count integer not null check (documents_count >= 0),
  pages_count integer not null check (pages_count >= 0),
  actor_id text not null,
  source_action text not null check (source_action in ('import-corpus', 'rollback-corpus')),
  created_at timestamptz not null default now()
);

create index if not exists course_corpus_revisions_course_created_at_idx
  on public.course_corpus_revisions (course_id, created_at desc, id desc);

create index if not exists course_corpus_revisions_course_revision_idx
  on public.course_corpus_revisions (course_id, revision, created_at desc);

alter table public.course_corpus_revisions enable row level security;
revoke all on table public.course_corpus_revisions from public, anon, authenticated;
grant select, insert, update on table public.course_corpus_revisions to service_role;

alter table study.finals_question_corrections
  add column if not exists actor_id text;
