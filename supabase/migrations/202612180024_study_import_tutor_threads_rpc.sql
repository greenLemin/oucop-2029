-- Dedicated transactional PostgreSQL RPC for atomic guest-to-account Tutor Chat transfers.
-- 1. Acquires both quota:guest-chat and quota:tutor-account transaction advisory locks
--    in deterministic sorted order (matching public.study_batch).
-- 2. Checks for any deleting guest thread (regardless of updated_at) or active run
--    within the busy window under lock, raising TUTOR_IMPORT_BUSY on conflict.
-- 3. Evaluates all 16 per-account and global tutor-account quota limits once under lock,
--    raising TUTOR_IMPORT_QUOTA_EXCEEDED if any limit fails.
-- 4. Atomically transfers chat_skills, chat_threads, chat_runs, chat_quizzes,
--    chat_quiz_attempts, chat_checkpoints, and chat_attachments, then verifies
--    zero guest rows remain across all seven tables before committing.

create or replace function public.study_import_tutor_threads(
  p_guest_owners text[],
  p_account_owners text[],
  p_account_scope text,
  p_now bigint,
  p_busy_window_ms bigint,
  p_upload_reservation_ttl_ms bigint,
  p_limits jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $study_import_tutor_threads$
declare
  v_owner_count integer;
  v_distinct_guest_count integer;
  v_lock_key text;
  v_busy_cutoff bigint;
  v_upload_cutoff bigint;

  v_max_threads bigint;
  v_max_global_threads bigint;
  v_max_skills bigint;
  v_max_global_skills bigint;
  v_max_files bigint;
  v_max_owner_bytes bigint;
  v_max_global_files bigint;
  v_max_global_bytes bigint;
  v_max_messages bigint;
  v_max_transcript_chars bigint;
  v_max_global_messages bigint;
  v_max_global_transcript_chars bigint;
  v_max_chunks bigint;
  v_max_chunk_chars bigint;
  v_max_global_chunks bigint;
  v_max_global_chunk_chars bigint;

  v_count bigint;
  v_sum numeric;
  v_reasoning_chars numeric;
  v_runs_chars numeric;
  v_quizzes_chars numeric;

  v_skills bigint := 0;
  v_threads bigint := 0;
  v_other bigint := 0;
  v_changed bigint := 0;
begin
  if p_guest_owners is null
     or p_account_owners is null
     or coalesce(array_length(p_guest_owners, 1), 0) = 0
     or array_length(p_guest_owners, 1) <> array_length(p_account_owners, 1)
  then
    raise exception 'Invalid tutor transfer owner mapping';
  end if;

  v_owner_count := array_length(p_guest_owners, 1);

  if exists (
    select 1
    from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
    where m.from_owner is null or btrim(m.from_owner) = ''
       or m.to_owner is null or btrim(m.to_owner) = ''
  ) then
    raise exception 'Invalid tutor transfer owner entry';
  end if;

  select count(distinct g)
  into v_distinct_guest_count
  from unnest(p_guest_owners) as g;

  if v_distinct_guest_count <> v_owner_count or (p_guest_owners && p_account_owners) then
    raise exception 'Invalid tutor transfer owner mapping';
  end if;

  if p_account_scope is null or btrim(p_account_scope) = '' then
    raise exception 'Invalid tutor transfer account scope';
  end if;

  if p_now is null
     or p_busy_window_ms is null or p_busy_window_ms < 0
     or p_upload_reservation_ttl_ms is null or p_upload_reservation_ttl_ms < 0
  then
    raise exception 'Invalid tutor transfer timing parameters';
  end if;

  if p_limits is null or jsonb_typeof(p_limits) <> 'object' then
    raise exception 'Invalid tutor transfer quota limits';
  end if;

  if exists (
    select 1
    from unnest(array[
      'max_threads',
      'max_global_threads',
      'max_skills',
      'max_global_skills',
      'max_files',
      'max_owner_bytes',
      'max_global_bytes',
      'max_messages',
      'max_transcript_chars',
      'max_global_messages',
      'max_global_transcript_chars',
      'max_chunks',
      'max_chunk_chars',
      'max_global_chunks',
      'max_global_chunk_chars'
    ]) as k
    where p_limits->>k is null or (p_limits->>k) !~ '^[0-9]{1,18}$'
  ) or (
    p_limits->>'max_global_files' is not null
    and (p_limits->>'max_global_files') !~ '^[0-9]{1,18}$'
  ) then
    raise exception 'Invalid tutor transfer quota limits';
  end if;

  v_max_threads := (p_limits->>'max_threads')::bigint;
  v_max_global_threads := (p_limits->>'max_global_threads')::bigint;
  v_max_skills := (p_limits->>'max_skills')::bigint;
  v_max_global_skills := (p_limits->>'max_global_skills')::bigint;
  v_max_files := (p_limits->>'max_files')::bigint;
  v_max_owner_bytes := (p_limits->>'max_owner_bytes')::bigint;
  v_max_global_files := case
    when p_limits->>'max_global_files' is null then null
    else (p_limits->>'max_global_files')::bigint
  end;
  v_max_global_bytes := (p_limits->>'max_global_bytes')::bigint;
  v_max_messages := (p_limits->>'max_messages')::bigint;
  v_max_transcript_chars := (p_limits->>'max_transcript_chars')::bigint;
  v_max_global_messages := (p_limits->>'max_global_messages')::bigint;
  v_max_global_transcript_chars := (p_limits->>'max_global_transcript_chars')::bigint;
  v_max_chunks := (p_limits->>'max_chunks')::bigint;
  v_max_chunk_chars := (p_limits->>'max_chunk_chars')::bigint;
  v_max_global_chunks := (p_limits->>'max_global_chunks')::bigint;
  v_max_global_chunk_chars := (p_limits->>'max_global_chunk_chars')::bigint;

  -- Acquire both domain advisory locks in deterministic sorted order to serialize
  -- against concurrent guest-chat and tutor-account mutations without deadlocks.
  for v_lock_key in
    select distinct btrim(k)
    from unnest(array['quota:guest-chat', 'quota:tutor-account']) as k
    where k is not null and btrim(k) <> ''
    order by 1
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_lock_key, 0));
  end loop;

  -- Fast path: nothing to transfer across any of the seven tables.
  if not exists (select 1 from chat_threads where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_skills where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_runs where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_quizzes where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_quiz_attempts where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_checkpoints where owner_id = any(p_guest_owners))
     and not exists (select 1 from chat_attachments where user_id = any(p_guest_owners))
  then
    return jsonb_build_object(
      'threads', 0,
      'skills', 0,
      'imported', 0
    );
  end if;

  v_busy_cutoff := p_now - p_busy_window_ms;
  v_upload_cutoff := p_now - p_upload_reservation_ttl_ms;

  -- Reject if any guest thread is deleting (regardless of updated_at) or has an active run within the window.
  if exists (
    select 1
    from chat_threads t
    where t.owner_id = any(p_guest_owners)
      and (
        t.active_run_id = 'deleting'
        or (t.active_run_id is not null and t.updated_at > v_busy_cutoff)
      )
  ) then
    raise exception using
      errcode = 'P0001',
      message = 'TUTOR_IMPORT_BUSY',
      detail = 'Finish the guest response before syncing Tutor chats.';
  end if;

  -- Evaluate all per-account and global tutor-account quota limits once under lock.
  -- 1-2. Threads (account & global)
  select count(*)
  into v_count
  from chat_threads t
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));
  if v_count > v_max_threads then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_threads';
  end if;

  select count(*)
  into v_count
  from chat_threads t
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));
  if v_count > v_max_global_threads then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_threads';
  end if;

  -- 3-4. Skills (account & global)
  select count(*)
  into v_count
  from chat_skills s
  where (s.quota_tier = 'tutor-account' and s.quota_account = p_account_scope)
     or (s.quota_tier = 'guest' and s.quota_account = any(p_guest_owners));
  if v_count > v_max_skills then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_skills';
  end if;

  select count(*)
  into v_count
  from chat_skills s
  where s.quota_tier = 'tutor-account'
     or (s.quota_tier = 'guest' and s.quota_account = any(p_guest_owners));
  if v_count > v_max_global_skills then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_skills';
  end if;

  -- 5-8. Active attachments count & bytes (account & global)
  select count(*), coalesce(sum(a.size), 0)
  into v_count, v_sum
  from chat_attachments a
  where (
      (a.quota_tier = 'tutor-account' and a.quota_account = p_account_scope)
      or (a.quota_tier = 'guest' and a.quota_account = any(p_guest_owners))
    )
    and (
      a.status <> 'uploading'
      or exists (
        select 1 from chat_upload_sessions s
        where s.attachment_id = a.id
          and (
            (s.state = 'open' and s.created_at >= v_upload_cutoff)
            or (s.state in ('part', 'completing', 'deleting') and s.lease_at >= v_upload_cutoff)
          )
      )
      or (
        not exists (select 1 from chat_upload_sessions s where s.attachment_id = a.id)
        and a.created_at >= v_upload_cutoff
      )
    );
  if v_count > v_max_files then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_files';
  end if;
  if v_sum > v_max_owner_bytes then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_owner_bytes';
  end if;

  select count(*), coalesce(sum(a.size), 0)
  into v_count, v_sum
  from chat_attachments a
  where (
      a.quota_tier = 'tutor-account'
      or (a.quota_tier = 'guest' and a.quota_account = any(p_guest_owners))
    )
    and (
      a.status <> 'uploading'
      or exists (
        select 1 from chat_upload_sessions s
        where s.attachment_id = a.id
          and (
            (s.state = 'open' and s.created_at >= v_upload_cutoff)
            or (s.state in ('part', 'completing', 'deleting') and s.lease_at >= v_upload_cutoff)
          )
      )
      or (
        not exists (select 1 from chat_upload_sessions s where s.attachment_id = a.id)
        and a.created_at >= v_upload_cutoff
      )
    );
  if v_max_global_files is not null and v_count > v_max_global_files then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_files';
  end if;
  if v_sum > v_max_global_bytes then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_bytes';
  end if;

  -- 9-10. Account messages & transcript chars
  select
    count(*),
    coalesce(sum(length(m.text) + length(m.payload) + length(coalesce(m.citations, '')) + length(coalesce(m.usage, ''))), 0)
  into v_count, v_sum
  from chat_messages m
  join chat_threads t on t.id = m.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));
  if v_count > v_max_messages then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_messages';
  end if;

  select coalesce(sum(length(r.content) + length(r.summary)), 0)
  into v_reasoning_chars
  from chat_message_reasoning r
  join chat_messages m on m.id = r.message_id
  join chat_threads t on t.id = m.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  select coalesce(sum(length(cr.payload)), 0)
  into v_runs_chars
  from chat_runs cr
  join chat_threads t on t.id = cr.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  select coalesce(sum(length(q.payload)), 0)
  into v_quizzes_chars
  from chat_quizzes q
  join chat_threads t on t.id = q.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  if (v_sum + v_reasoning_chars + v_runs_chars + v_quizzes_chars) > v_max_transcript_chars then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_transcript_chars';
  end if;

  -- 11-12. Global messages & transcript chars
  select
    count(*),
    coalesce(sum(length(m.text) + length(m.payload) + length(coalesce(m.citations, '')) + length(coalesce(m.usage, ''))), 0)
  into v_count, v_sum
  from chat_messages m
  join chat_threads t on t.id = m.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));
  if v_count > v_max_global_messages then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_messages';
  end if;

  select coalesce(sum(length(r.content) + length(r.summary)), 0)
  into v_reasoning_chars
  from chat_message_reasoning r
  join chat_messages m on m.id = r.message_id
  join chat_threads t on t.id = m.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  select coalesce(sum(length(cr.payload)), 0)
  into v_runs_chars
  from chat_runs cr
  join chat_threads t on t.id = cr.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  select coalesce(sum(length(q.payload)), 0)
  into v_quizzes_chars
  from chat_quizzes q
  join chat_threads t on t.id = q.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_guest_owners));

  if (v_sum + v_reasoning_chars + v_runs_chars + v_quizzes_chars) > v_max_global_transcript_chars then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_transcript_chars';
  end if;

  -- 13-16. Attachment chunks & chunk chars (account & global)
  select count(*), coalesce(sum(length(c.content)), 0)
  into v_count, v_sum
  from chat_attachment_chunks c
  join chat_attachments a on a.id = c.attachment_id
  where (a.quota_tier = 'tutor-account' and a.quota_account = p_account_scope)
     or (a.quota_tier = 'guest' and a.quota_account = any(p_guest_owners));
  if v_count > v_max_chunks then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_chunks';
  end if;
  if v_sum > v_max_chunk_chars then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_chunk_chars';
  end if;

  select count(*), coalesce(sum(length(c.content)), 0)
  into v_count, v_sum
  from chat_attachment_chunks c
  join chat_attachments a on a.id = c.attachment_id
  where a.quota_tier = 'tutor-account'
     or (a.quota_tier = 'guest' and a.quota_account = any(p_guest_owners));
  if v_count > v_max_global_chunks then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_chunks';
  end if;
  if v_sum > v_max_global_chunk_chars then
    raise exception using errcode = 'P0001', message = 'TUTOR_IMPORT_QUOTA_EXCEEDED', detail = 'max_global_chunk_chars';
  end if;

  -- Atomic transfer across all seven tables.
  -- Rename conflicting skill slugs without changing IDs referenced by threads.
  update chat_skills s
  set
    owner_id = m.to_owner,
    slug = case
      when exists (
        select 1
        from chat_skills existing
        where existing.owner_id = m.to_owner
          and existing.slug = s.slug
      ) then 'g-' || s.id
      else s.slug
    end
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where s.owner_id = m.from_owner;
  get diagnostics v_skills = row_count;

  update chat_threads t
  set owner_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_threads = row_count;

  update chat_runs t
  set owner_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_changed = row_count;
  v_other := v_other + v_changed;

  update chat_quizzes t
  set owner_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_changed = row_count;
  v_other := v_other + v_changed;

  update chat_quiz_attempts t
  set owner_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_changed = row_count;
  v_other := v_other + v_changed;

  update chat_checkpoints t
  set owner_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_changed = row_count;
  v_other := v_other + v_changed;

  update chat_attachments t
  set user_id = m.to_owner
  from unnest(p_guest_owners, p_account_owners) as m(from_owner, to_owner)
  where t.user_id = m.from_owner;
  get diagnostics v_changed = row_count;
  v_other := v_other + v_changed;

  -- Post-transfer invariant: zero guest rows may remain in any of the seven tables.
  if exists (select 1 from chat_skills where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_threads where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_runs where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_quizzes where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_quiz_attempts where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_checkpoints where owner_id = any(p_guest_owners))
     or exists (select 1 from chat_attachments where user_id = any(p_guest_owners))
  then
    raise exception using
      errcode = 'P0001',
      message = 'TUTOR_IMPORT_INCOMPLETE',
      detail = 'Guest tutor rows remained after transfer.';
  end if;

  return jsonb_build_object(
    'threads', v_threads,
    'skills', v_skills,
    'imported', v_threads + v_skills + v_other
  );
end
$study_import_tutor_threads$;

revoke all on function public.study_import_tutor_threads(text[], text[], text, bigint, bigint, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.study_import_tutor_threads(text[], text[], text, bigint, bigint, bigint, jsonb)
  to service_role;
