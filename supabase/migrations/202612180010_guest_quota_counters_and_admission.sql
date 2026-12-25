-- Maintain per-owner and global guest chat usage counters and move guest write
-- admission into a dedicated atomic RPC mirroring public.admit_ai_call.

create table if not exists study.chat_guest_usage (
  owner_id text primary key not null,
  threads bigint not null default 0,
  skills bigint not null default 0,
  messages bigint not null default 0,
  transcript_chars bigint not null default 0,
  attachment_files bigint not null default 0,
  attachment_bytes bigint not null default 0,
  attachment_chunks bigint not null default 0,
  attachment_chunk_chars bigint not null default 0,
  last_op text not null default '',
  updated_at bigint not null default 0
);

-- Partial index for excluding stale 'uploading' guest reservations in O(stale uploads)
-- without scanning completed attachments.
create index if not exists chat_attachments_guest_uploading
  on study.chat_attachments (user_id, created_at)
  where status = 'uploading' and user_id like 'tutor:%:guest:%';

-- Thread index on chat_quizzes for fast single-thread counter decrements on deleteThread.
create index if not exists chat_quizzes_thread
  on study.chat_quizzes (thread_id);

grant select, insert, update, delete on study.chat_guest_usage to service_role;

-- Backfill per-owner guest usage counters from existing study schema tables.
with
  guest_threads as (
    select owner_id, count(*)::bigint as threads
    from study.chat_threads
    where owner_id like 'tutor:%:guest:%'
    group by owner_id
  ),
  guest_skills as (
    select owner_id, count(*)::bigint as skills
    from study.chat_skills
    where owner_id like 'tutor:%:guest:%'
    group by owner_id
  ),
  guest_messages as (
    select
      t.owner_id,
      count(*)::bigint as messages,
      coalesce(sum(
        length(m.text) + length(m.payload) +
        length(coalesce(m.citations, '')) + length(coalesce(m.usage, ''))
      ), 0)::bigint as chars
    from study.chat_messages m
    join study.chat_threads t on t.id = m.thread_id
    where t.owner_id like 'tutor:%:guest:%'
    group by t.owner_id
  ),
  guest_reasoning as (
    select
      t.owner_id,
      coalesce(sum(length(r.content) + length(r.summary)), 0)::bigint as chars
    from study.chat_message_reasoning r
    join study.chat_messages m on m.id = r.message_id
    join study.chat_threads t on t.id = m.thread_id
    where t.owner_id like 'tutor:%:guest:%'
    group by t.owner_id
  ),
  guest_runs as (
    select
      t.owner_id,
      coalesce(sum(length(cr.payload)), 0)::bigint as chars
    from study.chat_runs cr
    join study.chat_threads t on t.id = cr.thread_id
    where t.owner_id like 'tutor:%:guest:%'
    group by t.owner_id
  ),
  guest_quizzes as (
    select
      t.owner_id,
      coalesce(sum(length(q.payload)), 0)::bigint as chars
    from study.chat_quizzes q
    join study.chat_threads t on t.id = q.thread_id
    where t.owner_id like 'tutor:%:guest:%'
    group by t.owner_id
  ),
  guest_attachments as (
    select
      a.user_id as owner_id,
      count(*)::bigint as attachment_files,
      coalesce(sum(a.size), 0)::bigint as attachment_bytes
    from study.chat_attachments a
    where a.user_id like 'tutor:%:guest:%'
    group by a.user_id
  ),
  guest_chunks as (
    select
      a.user_id as owner_id,
      count(*)::bigint as attachment_chunks,
      coalesce(sum(length(c.content)), 0)::bigint as attachment_chunk_chars
    from study.chat_attachment_chunks c
    join study.chat_attachments a on a.id = c.attachment_id
    where a.user_id like 'tutor:%:guest:%'
    group by a.user_id
  ),
  all_owners as (
    select owner_id from guest_threads
    union select owner_id from guest_skills
    union select owner_id from guest_messages
    union select owner_id from guest_reasoning
    union select owner_id from guest_runs
    union select owner_id from guest_quizzes
    union select owner_id from guest_attachments
    union select owner_id from guest_chunks
  )
insert into study.chat_guest_usage (
  owner_id,
  threads,
  skills,
  messages,
  transcript_chars,
  attachment_files,
  attachment_bytes,
  attachment_chunks,
  attachment_chunk_chars,
  updated_at
)
select
  o.owner_id,
  coalesce(gt.threads, 0),
  coalesce(gs.skills, 0),
  coalesce(gm.messages, 0),
  coalesce(gm.chars, 0) + coalesce(gr.chars, 0) + coalesce(grun.chars, 0) + coalesce(gq.chars, 0),
  coalesce(ga.attachment_files, 0),
  coalesce(ga.attachment_bytes, 0),
  coalesce(gc.attachment_chunks, 0),
  coalesce(gc.attachment_chunk_chars, 0),
  (extract(epoch from clock_timestamp()) * 1000)::bigint
from all_owners o
left join guest_threads gt on gt.owner_id = o.owner_id
left join guest_skills gs on gs.owner_id = o.owner_id
left join guest_messages gm on gm.owner_id = o.owner_id
left join guest_reasoning gr on gr.owner_id = o.owner_id
left join guest_runs grun on grun.owner_id = o.owner_id
left join guest_quizzes gq on gq.owner_id = o.owner_id
left join guest_attachments ga on ga.owner_id = o.owner_id
left join guest_chunks gc on gc.owner_id = o.owner_id
on conflict (owner_id) do update set
  threads = excluded.threads,
  skills = excluded.skills,
  messages = excluded.messages,
  transcript_chars = excluded.transcript_chars,
  attachment_files = excluded.attachment_files,
  attachment_bytes = excluded.attachment_bytes,
  attachment_chunks = excluded.attachment_chunks,
  attachment_chunk_chars = excluded.attachment_chunk_chars,
  updated_at = excluded.updated_at;

-- Upsert the global guest usage aggregate row (always present, initialized to 0s when empty).
insert into study.chat_guest_usage (
  owner_id,
  threads,
  skills,
  messages,
  transcript_chars,
  attachment_files,
  attachment_bytes,
  attachment_chunks,
  attachment_chunk_chars,
  updated_at
)
select
  '__global__',
  coalesce(sum(threads), 0)::bigint,
  coalesce(sum(skills), 0)::bigint,
  coalesce(sum(messages), 0)::bigint,
  coalesce(sum(transcript_chars), 0)::bigint,
  coalesce(sum(attachment_files), 0)::bigint,
  coalesce(sum(attachment_bytes), 0)::bigint,
  coalesce(sum(attachment_chunks), 0)::bigint,
  coalesce(sum(attachment_chunk_chars), 0)::bigint,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
from study.chat_guest_usage
where owner_id <> '__global__'
on conflict (owner_id) do update set
  threads = excluded.threads,
  skills = excluded.skills,
  messages = excluded.messages,
  transcript_chars = excluded.transcript_chars,
  attachment_files = excluded.attachment_files,
  attachment_bytes = excluded.attachment_bytes,
  attachment_chunks = excluded.attachment_chunks,
  attachment_chunk_chars = excluded.attachment_chunk_chars,
  updated_at = excluded.updated_at;

-- Dedicated atomic guest chat write admission RPC mirroring public.admit_ai_call:
-- deterministic per-scope advisory locks, scoped expired-row pruning, bounded
-- periodic cleanup (~1 in 16 calls), 16-way striped global writes, and atomic
-- subtransaction rollback on any scope denial.
create or replace function public.admit_guest_chat_write(
  p_call_id text,
  p_user_scope text,
  p_user_per_minute integer,
  p_ip_scope text,
  p_ip_per_minute integer,
  p_global_per_minute integer,
  p_now bigint,
  p_window_start bigint,
  p_admission_expires_at bigint
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_lock_scope text;
  v_stripe integer;
  v_global_scope text;
  v_prune_scopes text[];
  v_global_scopes constant text[] := array[
    'chat-write:global',
    'chat-write:global:0', 'chat-write:global:1', 'chat-write:global:2', 'chat-write:global:3',
    'chat-write:global:4', 'chat-write:global:5', 'chat-write:global:6', 'chat-write:global:7',
    'chat-write:global:8', 'chat-write:global:9', 'chat-write:global:10', 'chat-write:global:11',
    'chat-write:global:12', 'chat-write:global:13', 'chat-write:global:14', 'chat-write:global:15'
  ];
  v_count bigint;
  v_denied_scope text;
begin
  if p_call_id is null or p_user_scope is null or p_ip_scope is null then
    raise exception 'Invalid guest write admission parameters';
  end if;
  if p_user_per_minute is null or p_ip_per_minute is null or p_global_per_minute is null then
    raise exception 'Invalid guest write admission limits';
  end if;

  -- Lock only this request's user and IP scope keys in deterministic sorted order.
  for v_lock_scope in
    select distinct s
    from unnest(array[p_user_scope, p_ip_scope]) as s
    where s is not null
    order by s
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_lock_scope, 0));
  end loop;

  -- Deterministic 16-way stripe for global guest write distribution.
  v_stripe := (hashtextextended(p_call_id, 0) & 15)::integer;
  v_global_scope := 'chat-write:global:' || v_stripe::text;
  v_prune_scopes := array[p_user_scope, p_ip_scope, v_global_scope];

  -- Scoped expired-row pruning for this request's active scopes.
  delete from finals_ai_admissions
  where scope_key = any(v_prune_scopes)
    and expires_at <= p_now;

  -- Bounded periodic cleanup of stale expires_at rows across all scopes (~1 in 16 calls).
  if v_stripe = 0 then
    delete from finals_ai_admissions
    where ctid in (
      select ctid
      from finals_ai_admissions
      where expires_at <= p_now
      order by expires_at
      limit 200
      for update skip locked
    );
  end if;

  -- Dedicated transaction-scoped global advisory lock for guest write admission,
  -- isolated from admit_ai_call:global and study_batch's 290010 lock.
  perform pg_advisory_xact_lock(hashtextextended('admit_guest_chat_write:global', 0));

  -- Subtransaction ensures any scope denial rolls back all inserts atomically.
  begin
    -- 1. Per-user scope rate limit
    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = p_user_scope
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= p_user_per_minute then
      v_denied_scope := 'user';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
    values (p_call_id, p_user_scope, p_window_start, p_admission_expires_at);

    -- 2. Per-IP (or missing-IP fallback) scope rate limit
    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = p_ip_scope
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= p_ip_per_minute then
      v_denied_scope := 'ip';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
    values (p_call_id, p_ip_scope, p_window_start, p_admission_expires_at);

    -- 3. Global guest write scope across all 16 stripes (plus legacy 'chat-write:global')
    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = any(v_global_scopes)
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= p_global_per_minute then
      v_denied_scope := 'global';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
    values (p_call_id, v_global_scope, p_window_start, p_admission_expires_at);
  exception
    when sqlstate 'P0001' then
      return jsonb_build_object(
        'admitted', false,
        'scope', v_denied_scope,
        'kind', 'rate'
      );
  end;

  return jsonb_build_object('admitted', true);
end
$$;

revoke all on function public.admit_guest_chat_write(
  text, text, integer, text, integer, integer, bigint, bigint, bigint
) from public, anon, authenticated;
grant execute on function public.admit_guest_chat_write(
  text, text, integer, text, integer, integer, bigint, bigint, bigint
) to service_role;
