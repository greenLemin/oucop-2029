-- Harden public.import_tutor_threads busy guards to block imports while
-- thread deletion, live run heartbeats, active uploads, or upload deletion
-- sessions are in progress for any source guest owner.

create or replace function public.import_tutor_threads(
  p_from_owners text[],
  p_to_owners text[],
  p_account_scope text,
  p_active_run_cutoff bigint,
  p_upload_cutoff bigint,
  p_limits jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_len integer;
  v_distinct_from integer;
  v_distinct_to integer;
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
  v_total bigint;
  v_reasoning_chars bigint;
  v_run_chars bigint;
  v_quiz_chars bigint;
  v_skills bigint := 0;
  v_threads bigint := 0;
  v_other bigint := 0;
  v_rows bigint := 0;
  v_imported bigint := 0;
begin
  if p_from_owners is null or p_to_owners is null then
    raise exception 'Invalid tutor import owner mappings';
  end if;
  v_len := coalesce(array_length(p_from_owners, 1), 0);
  if v_len = 0 or v_len > 64 or v_len <> coalesce(array_length(p_to_owners, 1), 0) then
    raise exception 'Invalid tutor import owner mappings';
  end if;
  if exists (
    select 1
    from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
    where m.from_owner is null or btrim(m.from_owner) = ''
       or m.to_owner is null or btrim(m.to_owner) = ''
  ) then
    raise exception 'Invalid tutor import owner entry';
  end if;
  select count(distinct from_owner), count(distinct to_owner)
  into v_distinct_from, v_distinct_to
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner);
  if v_distinct_from <> v_len or v_distinct_to <> v_len or p_from_owners && p_to_owners then
    raise exception 'Duplicate or overlapping tutor import owner mappings';
  end if;

  if p_account_scope is null or btrim(p_account_scope) = ''
     or p_active_run_cutoff is null
     or p_upload_cutoff is null
  then
    raise exception 'Invalid tutor import parameters';
  end if;

  if p_limits is null or jsonb_typeof(p_limits) <> 'object' then
    raise exception 'Invalid tutor import limits';
  end if;

  if (p_limits->>'max_threads') is null or (p_limits->>'max_threads') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_threads') is null or (p_limits->>'max_global_threads') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_skills') is null or (p_limits->>'max_skills') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_skills') is null or (p_limits->>'max_global_skills') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_files') is null or (p_limits->>'max_files') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_owner_bytes') is null or (p_limits->>'max_owner_bytes') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_files') is null or (p_limits->>'max_global_files') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_bytes') is null or (p_limits->>'max_global_bytes') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_messages') is null or (p_limits->>'max_messages') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_transcript_chars') is null or (p_limits->>'max_transcript_chars') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_messages') is null or (p_limits->>'max_global_messages') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_transcript_chars') is null or (p_limits->>'max_global_transcript_chars') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_chunks') is null or (p_limits->>'max_chunks') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_chunk_chars') is null or (p_limits->>'max_chunk_chars') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_chunks') is null or (p_limits->>'max_global_chunks') !~ '^[0-9]{1,18}$'
     or (p_limits->>'max_global_chunk_chars') is null or (p_limits->>'max_global_chunk_chars') !~ '^[0-9]{1,18}$'
  then
    raise exception 'Invalid tutor import limit value';
  end if;

  v_max_threads := (p_limits->>'max_threads')::bigint;
  v_max_global_threads := (p_limits->>'max_global_threads')::bigint;
  v_max_skills := (p_limits->>'max_skills')::bigint;
  v_max_global_skills := (p_limits->>'max_global_skills')::bigint;
  v_max_files := (p_limits->>'max_files')::bigint;
  v_max_owner_bytes := (p_limits->>'max_owner_bytes')::bigint;
  v_max_global_files := (p_limits->>'max_global_files')::bigint;
  v_max_global_bytes := (p_limits->>'max_global_bytes')::bigint;
  v_max_messages := (p_limits->>'max_messages')::bigint;
  v_max_transcript_chars := (p_limits->>'max_transcript_chars')::bigint;
  v_max_global_messages := (p_limits->>'max_global_messages')::bigint;
  v_max_global_transcript_chars := (p_limits->>'max_global_transcript_chars')::bigint;
  v_max_chunks := (p_limits->>'max_chunks')::bigint;
  v_max_chunk_chars := (p_limits->>'max_chunk_chars')::bigint;
  v_max_global_chunks := (p_limits->>'max_global_chunks')::bigint;
  v_max_global_chunk_chars := (p_limits->>'max_global_chunk_chars')::bigint;

  -- Acquire both quota domain locks in sorted key order to match public.study_batch
  -- ('quota:guest-chat' < 'quota:tutor-account'), preventing deadlocks and mid-import guest writes.
  perform pg_advisory_xact_lock(hashtextextended('quota:guest-chat', 0));
  perform pg_advisory_xact_lock(hashtextextended('quota:tutor-account', 0));

  if not exists (
    select 1 from chat_threads where owner_id = any(p_from_owners)
    union all
    select 1 from chat_skills where owner_id = any(p_from_owners)
    limit 1
  ) then
    return jsonb_build_object(
      'status', 'empty',
      'threads', 0,
      'skills', 0,
      'imported', 0
    );
  end if;

  if exists (
    select 1
    from chat_threads
    where owner_id = any(p_from_owners)
      and (
        active_run_id = 'deleting'
        or (active_run_id is not null and updated_at > p_active_run_cutoff)
      )
    limit 1
  )
  or exists (
    select 1
    from chat_runs
    where owner_id = any(p_from_owners)
      and status in ('running', 'cancelling')
      and updated_at > p_active_run_cutoff
    limit 1
  )
  or exists (
    select 1
    from chat_attachments a
    where a.user_id = any(p_from_owners)
      and (
        (
          a.status = 'uploading'
          and (
            exists (
              select 1
              from chat_upload_sessions s
              where s.attachment_id = a.id
                and (
                  (s.state = 'open' and s.created_at >= p_upload_cutoff)
                  or (s.state in ('part', 'completing') and s.lease_at >= p_upload_cutoff)
                )
            )
            or (
              not exists (
                select 1
                from chat_upload_sessions s
                where s.attachment_id = a.id
              )
              and a.created_at >= p_upload_cutoff
            )
          )
        )
        or exists (
          select 1
          from chat_upload_sessions s
          where s.attachment_id = a.id
            and s.state = 'deleting'
        )
      )
    limit 1
  ) then
    return jsonb_build_object(
      'status', 'busy',
      'threads', 0,
      'skills', 0,
      'imported', 0
    );
  end if;

  -- 1-2. Thread caps (per-account and global)
  select count(*)
  into v_count
  from chat_threads
  where (quota_tier = 'tutor-account' and quota_account = p_account_scope)
     or (quota_tier = 'guest' and quota_account = any(p_from_owners));
  if v_count > v_max_threads then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  select count(*)
  into v_count
  from chat_threads
  where quota_tier = 'tutor-account'
     or (quota_tier = 'guest' and quota_account = any(p_from_owners));
  if v_count > v_max_global_threads then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 3-4. Skill caps (per-account and global)
  select count(*)
  into v_count
  from chat_skills
  where (quota_tier = 'tutor-account' and quota_account = p_account_scope)
     or (quota_tier = 'guest' and quota_account = any(p_from_owners));
  if v_count > v_max_skills then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  select count(*)
  into v_count
  from chat_skills
  where quota_tier = 'tutor-account'
     or (quota_tier = 'guest' and quota_account = any(p_from_owners));
  if v_count > v_max_global_skills then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 5-6. Active attachment caps (per-account count & bytes)
  select count(*), coalesce(sum(a.size), 0)
  into v_count, v_total
  from chat_attachments a
  where ((a.quota_tier = 'tutor-account' and a.quota_account = p_account_scope) or (a.quota_tier = 'guest' and a.quota_account = any(p_from_owners)))
    and (
      a.status <> 'uploading'
      or exists (
        select 1
        from chat_upload_sessions s
        where s.attachment_id = a.id
          and (
            (s.state = 'open' and s.created_at >= p_upload_cutoff)
            or (s.state in ('part', 'completing', 'deleting') and s.lease_at >= p_upload_cutoff)
          )
      )
      or (
        not exists (
          select 1
          from chat_upload_sessions s
          where s.attachment_id = a.id
        )
        and a.created_at >= p_upload_cutoff
      )
    );
  if v_count > v_max_files or v_total > v_max_owner_bytes then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 7-8. Active attachment caps (global count & bytes)
  select count(*), coalesce(sum(a.size), 0)
  into v_count, v_total
  from chat_attachments a
  where (a.quota_tier = 'tutor-account' or (a.quota_tier = 'guest' and a.quota_account = any(p_from_owners)))
    and (
      a.status <> 'uploading'
      or exists (
        select 1
        from chat_upload_sessions s
        where s.attachment_id = a.id
          and (
            (s.state = 'open' and s.created_at >= p_upload_cutoff)
            or (s.state in ('part', 'completing', 'deleting') and s.lease_at >= p_upload_cutoff)
          )
      )
      or (
        not exists (
          select 1
          from chat_upload_sessions s
          where s.attachment_id = a.id
        )
        and a.created_at >= p_upload_cutoff
      )
    );
  if v_count > v_max_global_files or v_total > v_max_global_bytes then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 9-10. Message & transcript char caps (per-account)
  select
    count(*),
    coalesce(sum(length(m.text) + length(m.payload) + length(coalesce(m.citations, '')) + length(coalesce(m.usage, ''))), 0)
  into v_count, v_total
  from chat_messages m
  join chat_threads t on t.id = m.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));
  if v_count > v_max_messages then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  select coalesce(sum(length(r.content) + length(r.summary)), 0)
  into v_reasoning_chars
  from chat_message_reasoning r
  join chat_messages m on m.id = r.message_id
  join chat_threads t on t.id = m.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  select coalesce(sum(length(cr.payload)), 0)
  into v_run_chars
  from chat_runs cr
  join chat_threads t on t.id = cr.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  select coalesce(sum(length(q.payload)), 0)
  into v_quiz_chars
  from chat_quizzes q
  join chat_threads t on t.id = q.thread_id
  where (t.quota_tier = 'tutor-account' and t.quota_account = p_account_scope)
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  if (v_total + v_reasoning_chars + v_run_chars + v_quiz_chars) > v_max_transcript_chars then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 11-12. Message & transcript char caps (global)
  select
    count(*),
    coalesce(sum(length(m.text) + length(m.payload) + length(coalesce(m.citations, '')) + length(coalesce(m.usage, ''))), 0)
  into v_count, v_total
  from chat_messages m
  join chat_threads t on t.id = m.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));
  if v_count > v_max_global_messages then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  select coalesce(sum(length(r.content) + length(r.summary)), 0)
  into v_reasoning_chars
  from chat_message_reasoning r
  join chat_messages m on m.id = r.message_id
  join chat_threads t on t.id = m.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  select coalesce(sum(length(cr.payload)), 0)
  into v_run_chars
  from chat_runs cr
  join chat_threads t on t.id = cr.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  select coalesce(sum(length(q.payload)), 0)
  into v_quiz_chars
  from chat_quizzes q
  join chat_threads t on t.id = q.thread_id
  where t.quota_tier = 'tutor-account'
     or (t.quota_tier = 'guest' and t.quota_account = any(p_from_owners));

  if (v_total + v_reasoning_chars + v_run_chars + v_quiz_chars) > v_max_global_transcript_chars then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 13-14. Attachment chunk caps (per-account count & chars)
  select count(*), coalesce(sum(length(c.content)), 0)
  into v_count, v_total
  from chat_attachment_chunks c
  join chat_attachments a on a.id = c.attachment_id
  where (a.quota_tier = 'tutor-account' and a.quota_account = p_account_scope)
     or (a.quota_tier = 'guest' and a.quota_account = any(p_from_owners));
  if v_count > v_max_chunks or v_total > v_max_chunk_chars then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- 15-16. Attachment chunk caps (global count & chars)
  select count(*), coalesce(sum(length(c.content)), 0)
  into v_count, v_total
  from chat_attachment_chunks c
  join chat_attachments a on a.id = c.attachment_id
  where a.quota_tier = 'tutor-account'
     or (a.quota_tier = 'guest' and a.quota_account = any(p_from_owners));
  if v_count > v_max_global_chunks or v_total > v_max_global_chunk_chars then
    return jsonb_build_object('status', 'quota_exceeded', 'threads', 0, 'skills', 0, 'imported', 0);
  end if;

  -- Atomic ownership transfer across all 7 tutor tables without repeating quota predicates.
  update chat_skills s
  set owner_id = m.to_owner,
      slug = case
        when exists (
          select 1
          from chat_skills existing
          where existing.owner_id = m.to_owner
            and existing.slug = s.slug
        ) then 'g-' || s.id
        else s.slug
      end
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where s.owner_id = m.from_owner;
  get diagnostics v_skills = row_count;

  update chat_threads t
  set owner_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where t.owner_id = m.from_owner;
  get diagnostics v_threads = row_count;

  update chat_runs r
  set owner_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where r.owner_id = m.from_owner;
  get diagnostics v_rows = row_count;
  v_other := v_other + v_rows;

  update chat_quizzes q
  set owner_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where q.owner_id = m.from_owner;
  get diagnostics v_rows = row_count;
  v_other := v_other + v_rows;

  update chat_quiz_attempts qa
  set owner_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where qa.owner_id = m.from_owner;
  get diagnostics v_rows = row_count;
  v_other := v_other + v_rows;

  update chat_checkpoints cp
  set owner_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where cp.owner_id = m.from_owner;
  get diagnostics v_rows = row_count;
  v_other := v_other + v_rows;

  update chat_attachments a
  set user_id = m.to_owner
  from unnest(p_from_owners, p_to_owners) as m(from_owner, to_owner)
  where a.user_id = m.from_owner;
  get diagnostics v_rows = row_count;
  v_other := v_other + v_rows;

  v_imported := v_threads + v_skills + v_other;
  return jsonb_build_object(
    'status', case when v_imported > 0 then 'imported' else 'empty' end,
    'threads', v_threads,
    'skills', v_skills,
    'imported', v_imported
  );
end
$$;

revoke all on function public.import_tutor_threads(text[], text[], text, bigint, bigint, jsonb)
  from public, anon, authenticated;
grant execute on function public.import_tutor_threads(text[], text[], text, bigint, bigint, jsonb)
  to service_role;
