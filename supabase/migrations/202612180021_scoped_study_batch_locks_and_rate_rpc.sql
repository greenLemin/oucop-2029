-- Dedicated atomic rate-scope admission/refund RPCs backed by study.finals_ai_rate_counters
-- and domain-scoped advisory locks in public.study_batch (removing global lock 290010).

-- Atomic multi-scope fixed-window rate admission RPC:
-- 1. Runs bounded periodic cleanup (~1 in 16 calls) of expired rows in study.finals_ai_rate_counters.
-- 2. Accepts optional per-scope window_start and expires_at (falling back to p_window_start / p_expires_at)
--    and validates integer bounds before casting.
-- 3. Deduplicates and iterates scopes in deterministic sorted order (scope_key ASC, window_start ASC)
--    with min(limit) and max(expires_at) to prevent row-lock deadlocks.
-- 4. Atomically upserts (scope_key, window_start) with WHERE count < limit inside a subtransaction,
--    rolling back all increments if any scope exceeds its limit.
-- 5. Acquires zero global advisory locks.
create or replace function public.admit_rate_scopes(
  p_call_id text,
  p_scopes jsonb,
  p_now bigint,
  p_window_start bigint,
  p_expires_at bigint
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_bucket integer;
  v_scope record;
  v_count integer;
  v_denied_scope text;
begin
  if p_call_id is null or btrim(p_call_id) = '' or p_now is null or p_window_start is null or p_expires_at is null then
    raise exception 'Invalid rate admission parameters';
  end if;
  if p_scopes is null or jsonb_typeof(p_scopes) <> 'array' or jsonb_array_length(p_scopes) = 0 then
    raise exception 'Invalid rate scopes';
  end if;
  if jsonb_array_length(p_scopes) > 32 then
    raise exception 'Too many rate scopes';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(p_scopes) as elem
    where jsonb_typeof(elem) <> 'object'
       or nullif(btrim(elem->>'scope_key'), '') is null
       or elem->>'limit' is null
       or (elem->>'limit') !~ '^-?[0-9]{1,9}$'
       or (
         elem->>'window_start' is not null
         and (elem->>'window_start') !~ '^-?[0-9]{1,18}$'
       )
       or (
         elem->>'expires_at' is not null
         and (elem->>'expires_at') !~ '^-?[0-9]{1,18}$'
       )
  ) then
    raise exception 'Invalid rate scope entry';
  end if;

  -- Bounded incremental cleanup of stale expired rate counters (~1 in 16 calls).
  v_bucket := (hashtextextended(p_call_id, 0) & 15)::integer;
  if v_bucket = 0 then
    delete from finals_ai_rate_counters
    where ctid in (
      select ctid
      from finals_ai_rate_counters
      where expires_at <= p_now
      order by expires_at
      limit 200
      for update skip locked
    );
  end if;

  -- Subtransaction ensures any scope denial atomically rolls back all prior increments.
  begin
    for v_scope in
      select
        btrim(elem->>'scope_key') as scope_key,
        coalesce((elem->>'window_start')::bigint, p_window_start) as scope_window_start,
        min((elem->>'limit')::integer) as scope_limit,
        max(coalesce((elem->>'expires_at')::bigint, p_expires_at)) as scope_expires_at
      from jsonb_array_elements(p_scopes) as elem
      group by
        btrim(elem->>'scope_key'),
        coalesce((elem->>'window_start')::bigint, p_window_start)
      order by 1 asc, 2 asc
    loop
      if v_scope.scope_limit <= 0 then
        v_denied_scope := v_scope.scope_key;
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      values (v_scope.scope_key, v_scope.scope_window_start, 1, v_scope.scope_expires_at)
      on conflict (scope_key, window_start) do update
        set count = finals_ai_rate_counters.count + 1,
            expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
        where finals_ai_rate_counters.count < v_scope.scope_limit
      returning count into v_count;

      if not found then
        v_denied_scope := v_scope.scope_key;
        raise exception using errcode = 'P0001';
      end if;
    end loop;
  exception
    when sqlstate 'P0001' then
      return jsonb_build_object(
        'admitted', false,
        'scope', v_denied_scope
      );
  end;

  return jsonb_build_object('admitted', true);
end
$$;

revoke all on function public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint)
  from public, anon, authenticated;
grant execute on function public.admit_rate_scopes(text, jsonb, bigint, bigint, bigint)
  to service_role;

-- Matching decrement RPC for refunded rate admissions (e.g. guest question report insert races/failures).
create or replace function public.refund_rate_scopes(
  p_scope_keys text[],
  p_window_start bigint
) returns void
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_keys text[];
begin
  if p_scope_keys is null or p_window_start is null then
    return;
  end if;

  select array_agg(distinct btrim(k) order by btrim(k))
  into v_keys
  from unnest(p_scope_keys) as k
  where k is not null and btrim(k) <> '';

  if v_keys is null or coalesce(array_length(v_keys, 1), 0) = 0 then
    return;
  end if;

  -- Lock affected rows in deterministic sorted order to prevent deadlocks.
  perform 1
  from finals_ai_rate_counters c
  where c.window_start = p_window_start
    and c.scope_key = any(v_keys)
  order by c.scope_key
  for update;

  update finals_ai_rate_counters c
  set count = greatest(0, c.count - 1)
  where c.window_start = p_window_start
    and c.scope_key = any(v_keys);
end
$$;

revoke all on function public.refund_rate_scopes(text[], bigint)
  from public, anon, authenticated;
grant execute on function public.refund_rate_scopes(text[], bigint)
  to service_role;

-- Drop legacy 1-argument overload so public.study_batch(jsonb, text[] default null)
-- resolves unambiguously for both 1-argument and 2-argument callers.
drop function if exists public.study_batch(jsonb);

-- public.study_batch: acquires domain-scoped transaction advisory locks from lock_keys
-- in deterministic sorted order using hashtextextended(key, 0), removing the legacy global
-- advisory lock. Preserves the SQL allowlist guard (including storage_gc_*), linear jsonb[]
-- accumulation, and lexical classifier.
create or replace function public.study_batch(
  statements jsonb,
  lock_keys text[] default null
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $study_batch$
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
  j integer;
  ch text;
  word text;
  prev_ch text;
  in_single boolean;
  escape_single boolean;
  in_double boolean;
  escape_double boolean;
  dollar_tag text;
  paren_depth integer;
  main_kw text;
  expect_cte_body boolean;
  saw_cte_body boolean;
  v_lock_key text;
begin
  if jsonb_array_length(statements) > 500 then
    raise exception 'Batch too large';
  end if;

  if lock_keys is not null then
    if coalesce(array_length(lock_keys, 1), 0) > 32 then
      raise exception 'Too many lock keys';
    end if;

    for v_lock_key in
      select distinct btrim(k)
      from unnest(lock_keys) as k
      where k is not null and btrim(k) <> ''
      order by 1
    loop
      perform pg_advisory_xact_lock(hashtextextended(v_lock_key, 0));
    end loop;
  end if;

  for item in select * from jsonb_array_elements(statements) loop
    query := btrim(item->>'query', E' \n\r\t');
    args := item->'args';

    if query !~* '^(select|insert into|update|delete from|with)\s' or
       query ~ '(;|--|/\*)' or query !~* '\m(finals_[a-z_]+|chat_[a-z_]+|storage_gc_[a-z_]+)\M'
    then
      raise exception 'Invalid study operation';
    end if;

    if query ~* '^select\s' then
      returns_rows := true;
    else
      returns_rows := false;
      if query ~* '^with\s' or query ~* '\mreturning\M' then
        q_len := length(query);
        i := 1;
        in_single := false;
        escape_single := false;
        in_double := false;
        escape_double := false;
        dollar_tag := '';
        paren_depth := 0;
        main_kw := '';
        expect_cte_body := false;
        saw_cte_body := false;

        while i <= q_len loop
          if dollar_tag <> '' then
            if substr(query, i, length(dollar_tag)) = dollar_tag then
              i := i + length(dollar_tag);
              dollar_tag := '';
            else
              i := i + 1;
            end if;
          else
            ch := substr(query, i, 1);
            if in_single then
              if escape_single and ch = E'\\' then
                i := i + 2;
              elsif ch = '''' then
                if substr(query, i + 1, 1) = '''' then
                  i := i + 2;
                else
                  in_single := false;
                  escape_single := false;
                  i := i + 1;
                end if;
              else
                i := i + 1;
              end if;
            elsif in_double then
              if escape_double and ch = E'\\' then
                i := i + 2;
              elsif ch = '"' then
                if substr(query, i + 1, 1) = '"' then
                  i := i + 2;
                else
                  in_double := false;
                  escape_double := false;
                  i := i + 1;
                end if;
              else
                i := i + 1;
              end if;
            elsif ch = '''' then
              escape_single := false;
              if i > 1 then
                prev_ch := substr(query, i - 1, 1);
                if prev_ch in ('e', 'E')
                   and (i = 2 or substr(query, i - 2, 1) !~ '^[A-Za-z0-9_$]$')
                then
                  escape_single := true;
                elsif prev_ch = '&'
                   and i > 2
                   and lower(substr(query, i - 2, 1)) = 'u'
                   and (i = 3 or substr(query, i - 3, 1) !~ '^[A-Za-z0-9_$]$')
                then
                  escape_single := true;
                end if;
              end if;
              in_single := true;
              i := i + 1;
            elsif ch = '"' then
              escape_double := false;
              if i > 2
                 and substr(query, i - 1, 1) = '&'
                 and lower(substr(query, i - 2, 1)) = 'u'
                 and (i = 3 or substr(query, i - 3, 1) !~ '^[A-Za-z0-9_$]$')
              then
                escape_double := true;
              end if;
              in_double := true;
              i := i + 1;
            elsif ch = '$' then
              j := i + 1;
              if j <= q_len and substr(query, j, 1) = '$' then
                dollar_tag := '$$';
                i := j + 1;
              elsif j <= q_len and substr(query, j, 1) ~ '^[A-Za-z_]$' then
                j := j + 1;
                while j <= q_len and substr(query, j, 1) ~ '^[A-Za-z0-9_]$' loop
                  j := j + 1;
                end loop;
                if j <= q_len and substr(query, j, 1) = '$' then
                  dollar_tag := substr(query, i, j - i + 1);
                  i := j + 1;
                else
                  i := i + 1;
                end if;
              else
                i := i + 1;
              end if;
            elsif ch = '(' then
              if paren_depth = 0 and expect_cte_body then
                expect_cte_body := false;
                saw_cte_body := true;
                paren_depth := 1;
              elsif paren_depth = 0 and saw_cte_body and main_kw = ''
                 and substr(query, i + 1) ~* '^\s*(\(|(select|insert|update|delete|values|table|with|merge)\M)'
              then
                returns_rows := true;
                exit;
              else
                paren_depth := paren_depth + 1;
              end if;
              i := i + 1;
            elsif ch = ')' then
              if paren_depth > 0 then
                paren_depth := paren_depth - 1;
              end if;
              i := i + 1;
            elsif ch ~ '^[A-Za-z_]$' then
              j := i + 1;
              while j <= q_len and substr(query, j, 1) ~ '^[A-Za-z0-9_$]$' loop
                j := j + 1;
              end loop;
              word := lower(substr(query, i, j - i));
              if paren_depth = 0 then
                if word = 'as' and main_kw = '' then
                  expect_cte_body := true;
                end if;
                if main_kw = ''
                   and word in ('select', 'insert', 'update', 'delete', 'values', 'table', 'merge')
                then
                  main_kw := word;
                  if word in ('select', 'values', 'table') then
                    returns_rows := true;
                    exit;
                  end if;
                elsif word = 'returning'
                   and main_kw in ('insert', 'update', 'delete', 'merge')
                then
                  returns_rows := true;
                  exit;
                end if;
              end if;
              i := j;
            else
              i := i + 1;
            end if;
          end if;
        end loop;
      end if;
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
$study_batch$;

revoke all on function public.study_batch(jsonb, text[]) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb, text[]) to service_role;
