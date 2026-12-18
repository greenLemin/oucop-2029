-- Leading expires_at indexes for fast expiration deletes.
create index if not exists finals_ai_admissions_expires_at
  on study.finals_ai_admissions (expires_at);
create index if not exists finals_ai_active_expires_at
  on study.finals_ai_active (expires_at);
create index if not exists finals_guest_steps_expires_at
  on study.finals_guest_steps (expires_at);

-- Server-only transaction boundary without global AI advisory lock,
-- using jsonb_agg for read queries and linear array accumulation.
create or replace function public.study_batch(statements jsonb) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,study as $$
declare
  item jsonb;
  query text;
  args jsonb;
  rec record;
  rows jsonb;
  row_items jsonb[];
  changed bigint;
  result_items jsonb[] := '{}';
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
    rows := '[]'::jsonb;
    if query ~* '^(select|with)\s' and query !~* '\m(insert\s+into|update\s|delete\s+from|returning)\M' then
      execute 'select coalesce(jsonb_agg(to_jsonb(_row)), ''[]''::jsonb) from (' || query || ') as _row'
        into rows using args;
      changed := jsonb_array_length(rows);
    elsif query ~* '^(select|with)\s|\mreturning\M' then
      row_items := '{}';
      for rec in execute query using args loop
        row_items := array_append(row_items, to_jsonb(rec));
      end loop;
      rows := coalesce(to_jsonb(row_items), '[]'::jsonb);
      changed := jsonb_array_length(rows);
    else
      execute query using args;
      get diagnostics changed = row_count;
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
end $$;

revoke all on function public.study_batch(jsonb) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb) to service_role;

-- Atomic, per-scope AI admission RPC with strict tier lock ordering (user -> ip -> global).
create or replace function public.admit_ai_call(
  p_call_id text,
  p_now bigint,
  p_window_start bigint,
  p_expires_at bigint,
  p_active_expires_at bigint,
  p_scopes jsonb
) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,study as $$
declare
  scope_item jsonb;
  v_scope_key text;
  v_calls_per_minute bigint;
  v_concurrent bigint;
  v_count bigint;
begin
  if jsonb_typeof(p_scopes) <> 'array' or jsonb_array_length(p_scopes) = 0 then
    raise exception 'Invalid admission scopes';
  end if;

  for scope_item in
    select value
    from jsonb_array_elements(p_scopes) as t(value)
    order by
      case split_part(value->>'key', ':', 1)
        when 'user' then 1
        when 'ip' then 2
        when 'global' then 3
        else 4
      end,
      value->>'key'
  loop
    v_scope_key := scope_item->>'key';
    v_calls_per_minute := (scope_item->>'callsPerMinute')::bigint;
    v_concurrent := (scope_item->>'concurrent')::bigint;

    perform pg_advisory_xact_lock(290010, hashtext(v_scope_key));

    delete from finals_ai_admissions
    where scope_key = v_scope_key and expires_at <= p_now;

    delete from finals_ai_active
    where scope_key = v_scope_key and expires_at <= p_now;

    select count(*) into v_count
    from finals_ai_admissions
    where scope_key = v_scope_key
      and window_start = p_window_start
      and expires_at > p_now;

    if v_count >= v_calls_per_minute then
      return jsonb_build_object(
        'admitted', false,
        'scope', split_part(v_scope_key, ':', 1),
        'kind', 'rate'
      );
    end if;

    select count(*) into v_count
    from finals_ai_active
    where scope_key = v_scope_key
      and expires_at > p_now;

    if v_count >= v_concurrent then
      return jsonb_build_object(
        'admitted', false,
        'scope', split_part(v_scope_key, ':', 1),
        'kind', 'concurrency'
      );
    end if;
  end loop;

  insert into finals_ai_admissions (call_id, scope_key, window_start, expires_at)
  select p_call_id, s->>'key', p_window_start, p_expires_at
  from jsonb_array_elements(p_scopes) as s;

  insert into finals_ai_active (call_id, scope_key, expires_at)
  select p_call_id, s->>'key', p_active_expires_at
  from jsonb_array_elements(p_scopes) as s;

  return jsonb_build_object('admitted', true);
end $$;

revoke all on function public.admit_ai_call(text, bigint, bigint, bigint, bigint, jsonb) from public, anon, authenticated;
grant execute on function public.admit_ai_call(text, bigint, bigint, bigint, bigint, jsonb) to service_role;
