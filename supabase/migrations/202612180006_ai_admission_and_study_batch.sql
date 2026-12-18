-- Add missing leading expires_at indexes for AI admission tables and partial active-run index for chat_runs.
create index if not exists finals_ai_admissions_expires_at
  on study.finals_ai_admissions (expires_at);

create index if not exists finals_ai_active_expires_at
  on study.finals_ai_active (expires_at);

create index if not exists chat_runs_active_reconcile
  on study.chat_runs (thread_id, owner_id, updated_at)
  where status in ('running', 'cancelling');

-- Dedicated atomic AI admission RPC with per-scope advisory locks and 16-stripe global accounting.
create or replace function public.admit_ai_call(
  p_call_id text,
  p_user_scope text,
  p_user_per_minute integer,
  p_user_concurrent integer,
  p_ip_scope text,
  p_ip_per_minute integer,
  p_ip_concurrent integer,
  p_global_per_minute integer,
  p_global_concurrent integer,
  p_now bigint,
  p_window_start bigint,
  p_admission_expires_at bigint,
  p_active_expires_at bigint,
  p_anon_ip_scope text default null,
  p_anon_ip_per_minute integer default null,
  p_anon_ip_concurrent integer default null,
  p_anon_global_per_minute integer default null,
  p_anon_global_concurrent integer default null
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_lock_scope text;
  v_stripe integer;
  v_global_scope text;
  v_anon_global_scope text;
  v_prune_scopes text[];
  v_global_scopes constant text[] := array[
    'global',
    'global:0', 'global:1', 'global:2', 'global:3',
    'global:4', 'global:5', 'global:6', 'global:7',
    'global:8', 'global:9', 'global:10', 'global:11',
    'global:12', 'global:13', 'global:14', 'global:15'
  ];
  v_anon_global_scopes constant text[] := array[
    'anon-global',
    'anon-global:0', 'anon-global:1', 'anon-global:2', 'anon-global:3',
    'anon-global:4', 'anon-global:5', 'anon-global:6', 'anon-global:7',
    'anon-global:8', 'anon-global:9', 'anon-global:10', 'anon-global:11',
    'anon-global:12', 'anon-global:13', 'anon-global:14', 'anon-global:15'
  ];
  v_count bigint;
  v_denied_scope text;
  v_denied_kind text;
begin
  if p_call_id is null or p_user_scope is null then
    raise exception 'Invalid admission parameters';
  end if;
  if p_ip_scope is not null and (p_ip_per_minute is null or p_ip_concurrent is null) then
    raise exception 'Invalid IP admission limits';
  end if;
  if p_anon_ip_scope is not null and (p_anon_ip_per_minute is null or p_anon_ip_concurrent is null) then
    raise exception 'Invalid anonymous IP admission limits';
  end if;
  if (p_anon_global_per_minute is null) <> (p_anon_global_concurrent is null) then
    raise exception 'Invalid anonymous global admission limits';
  end if;

  -- Lock only the request's user:, optional anon-ip:, and optional ip: scope keys in deterministic sorted order.
  for v_lock_scope in
    select distinct s
    from unnest(array[p_user_scope, p_anon_ip_scope, p_ip_scope]) as s
    where s is not null
    order by s
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_lock_scope, 0));
  end loop;

  -- Deterministic 16-way stripe for global and anon-global accounting without a global advisory lock.
  v_stripe := (hashtextextended(p_call_id, 0) & 15)::integer;
  v_global_scope := 'global:' || v_stripe::text;
  v_anon_global_scope := case
    when p_anon_global_per_minute is not null then 'anon-global:' || v_stripe::text
    else null
  end;
  v_prune_scopes := array_remove(
    array[p_user_scope, p_anon_ip_scope, p_ip_scope, v_anon_global_scope, v_global_scope],
    null
  );

  -- Scoped expired-row pruning for this request's active scopes.
  delete from finals_ai_admissions
  where scope_key = any(v_prune_scopes)
    and expires_at <= p_now;

  delete from finals_ai_active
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

    delete from finals_ai_active
    where ctid in (
      select ctid
      from finals_ai_active
      where expires_at <= p_now
      order by expires_at
      limit 200
      for update skip locked
    );
  end if;

  -- Subtransaction ensures any limit denial rolls back all inserts atomically.
  begin
    -- 1. User scope rate + concurrency
    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = p_user_scope
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= p_user_per_minute then
      v_denied_scope := 'user';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
    values (p_call_id, p_user_scope, p_window_start, p_admission_expires_at);

    select count(*) into v_count
    from finals_ai_active
    where scope_key = p_user_scope
      and expires_at > p_now;

    if v_count >= p_user_concurrent then
      v_denied_scope := 'user';
      v_denied_kind := 'concurrency';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_active(call_id, scope_key, expires_at)
    values (p_call_id, p_user_scope, p_active_expires_at);

    -- 2. Optional anonymous IP scope rate + concurrency
    if p_anon_ip_scope is not null then
      select count(*) into v_count
      from finals_ai_admissions
      where scope_key = p_anon_ip_scope
        and window_start = p_window_start
        and expires_at > p_now;

      if v_count >= p_anon_ip_per_minute then
        v_denied_scope := 'anon-ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
      values (p_call_id, p_anon_ip_scope, p_window_start, p_admission_expires_at);

      select count(*) into v_count
      from finals_ai_active
      where scope_key = p_anon_ip_scope
        and expires_at > p_now;

      if v_count >= p_anon_ip_concurrent then
        v_denied_scope := 'anon-ip';
        v_denied_kind := 'concurrency';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_active(call_id, scope_key, expires_at)
      values (p_call_id, p_anon_ip_scope, p_active_expires_at);
    end if;

    -- 3. Optional IP scope rate + concurrency
    if p_ip_scope is not null then
      select count(*) into v_count
      from finals_ai_admissions
      where scope_key = p_ip_scope
        and window_start = p_window_start
        and expires_at > p_now;

      if v_count >= p_ip_per_minute then
        v_denied_scope := 'ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
      values (p_call_id, p_ip_scope, p_window_start, p_admission_expires_at);

      select count(*) into v_count
      from finals_ai_active
      where scope_key = p_ip_scope
        and expires_at > p_now;

      if v_count >= p_ip_concurrent then
        v_denied_scope := 'ip';
        v_denied_kind := 'concurrency';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_active(call_id, scope_key, expires_at)
      values (p_call_id, p_ip_scope, p_active_expires_at);
    end if;

    -- 4. Optional anonymous global scope rate + concurrency across all 16 stripes (plus legacy 'anon-global')
    if p_anon_global_per_minute is not null then
      select count(*) into v_count
      from finals_ai_admissions
      where scope_key = any(v_anon_global_scopes)
        and window_start = p_window_start
        and expires_at > p_now;

      if v_count >= p_anon_global_per_minute then
        v_denied_scope := 'anon-global';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
      values (p_call_id, v_anon_global_scope, p_window_start, p_admission_expires_at);

      select count(*) into v_count
      from finals_ai_active
      where scope_key = any(v_anon_global_scopes)
        and expires_at > p_now;

      if v_count >= p_anon_global_concurrent then
        v_denied_scope := 'anon-global';
        v_denied_kind := 'concurrency';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_active(call_id, scope_key, expires_at)
      values (p_call_id, v_anon_global_scope, p_active_expires_at);
    end if;

    -- 5. Global scope rate + concurrency across all 16 stripes (plus legacy 'global')
    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = any(v_global_scopes)
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= p_global_per_minute then
      v_denied_scope := 'global';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_admissions(call_id, scope_key, window_start, expires_at)
    values (p_call_id, v_global_scope, p_window_start, p_admission_expires_at);

    select count(*) into v_count
    from finals_ai_active
    where scope_key = any(v_global_scopes)
      and expires_at > p_now;

    if v_count >= p_global_concurrent then
      v_denied_scope := 'global';
      v_denied_kind := 'concurrency';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_active(call_id, scope_key, expires_at)
    values (p_call_id, v_global_scope, p_active_expires_at);
  exception
    when sqlstate 'P0001' then
      return jsonb_build_object(
        'admitted', false,
        'scope', v_denied_scope,
        'kind', v_denied_kind
      );
  end;

  return jsonb_build_object('admitted', true);
end
$$;

revoke all on function public.admit_ai_call(
  text, text, integer, integer, text, integer, integer, integer, integer, bigint, bigint, bigint, bigint,
  text, integer, integer, integer, integer
) from public, anon, authenticated;
grant execute on function public.admit_ai_call(
  text, text, integer, integer, text, integer, integer, integer, integer, bigint, bigint, bigint, bigint,
  text, integer, integer, integer, integer
) to service_role;

-- Lean public.study_batch: remove global advisory lock, use linear jsonb[] accumulation,
-- and capture rows for non-recursive WITH ... SELECT queries while keeping rowless writable CTEs in the non-returning branch.
create or replace function public.study_batch(statements jsonb) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  item jsonb;
  query text;
  args jsonb;
  rec record;
  row_items jsonb[];
  rows jsonb;
  changed bigint;
  result_items jsonb[] := array[]::jsonb[];
  returns_rows boolean;
  q_len integer;
  i integer;
  ch text;
  in_single boolean;
  in_double boolean;
  paren_depth integer;
  rest text;
  main_stmt text;
begin
  if jsonb_array_length(statements) > 500 then
    raise exception 'Batch too large';
  end if;

  for item in select * from jsonb_array_elements(statements) loop
    query := btrim(item->>'query', E' \n\r\t');
    args := item->'args';

    if query !~* '^(select|insert into|update|delete from|with)\s' or
       query ~ '(;|--|/\*)' or query !~* '\m(finals_[a-z_]+|chat_[a-z_]+)\M'
    then
      raise exception 'Invalid study operation';
    end if;

    if query ~* '^select\s' then
      returns_rows := true;
    elsif query ~* '^with\s' then
      -- Scan past parenthesized CTE bodies (respecting quoted strings) to inspect the top-level main statement.
      q_len := length(query);
      i := 1;
      in_single := false;
      in_double := false;
      paren_depth := 0;
      main_stmt := '';
      while i <= q_len loop
        ch := substr(query, i, 1);
        if in_single then
          if ch = '''' then
            if i < q_len and substr(query, i + 1, 1) = '''' then
              i := i + 1;
            else
              in_single := false;
            end if;
          end if;
        elsif in_double then
          if ch = '"' then
            if i < q_len and substr(query, i + 1, 1) = '"' then
              i := i + 1;
            else
              in_double := false;
            end if;
          end if;
        else
          if ch = '''' then
            in_single := true;
          elsif ch = '"' then
            in_double := true;
          elsif ch = '(' then
            paren_depth := paren_depth + 1;
          elsif ch = ')' then
            paren_depth := paren_depth - 1;
            if paren_depth = 0 then
              rest := btrim(substr(query, i + 1), E' \n\r\t');
              if rest ~* '^(select|insert|update|delete|values|table)\M' or left(rest, 1) = '(' then
                main_stmt := rest;
                exit;
              end if;
            end if;
          end if;
        end if;
        i := i + 1;
      end loop;
      returns_rows := main_stmt ~* '^(select|values|table)\M'
        or left(main_stmt, 1) = '('
        or main_stmt ~* '\mreturning\M';
    else
      returns_rows := query ~* '\mreturning\M';
    end if;

    row_items := array[]::jsonb[];
    if returns_rows then
      for rec in execute query using args loop
        row_items := array_append(row_items, to_jsonb(rec));
      end loop;
      changed := coalesce(array_length(row_items, 1), 0);
      rows := coalesce(to_jsonb(row_items), '[]'::jsonb);
    else
      execute query using args;
      get diagnostics changed = row_count;
      rows := '[]'::jsonb;
    end if;

    result_items := array_append(
      result_items,
      jsonb_build_object(
        'results', rows,
        'meta', jsonb_build_object('changes', changed),
        'success', true
      )
    );
  end loop;

  return coalesce(to_jsonb(result_items), '[]'::jsonb);
end
$$;

revoke all on function public.study_batch(jsonb) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb) to service_role;
