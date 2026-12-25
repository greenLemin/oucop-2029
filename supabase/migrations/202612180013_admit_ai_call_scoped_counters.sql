-- Scoped-lock AI admission RPC with atomic fixed-window rate counters,
-- atomic global concurrency counters, dedicated release_ai_call RPC,
-- and public.study_batch preserving the 0004 guest quota/report marker lock.

create index if not exists finals_ai_admissions_expires_at
  on study.finals_ai_admissions (expires_at);

create index if not exists finals_ai_active_expires_at
  on study.finals_ai_active (expires_at);

create table if not exists study.finals_ai_rate_counters (
  scope_key text not null,
  window_start bigint not null,
  count integer not null default 0,
  expires_at bigint not null,
  primary key (scope_key, window_start)
);

create index if not exists finals_ai_rate_counters_expires_at
  on study.finals_ai_rate_counters (expires_at);

create table if not exists study.finals_ai_active_counters (
  scope_key text primary key,
  active_count integer not null default 0,
  updated_at bigint not null default 0
);

-- Study schema tables keep 0002's no-RLS convention: revoke direct API roles and
-- grant only service_role so security-invoker RPCs can access the new tables.
revoke all on table study.finals_ai_rate_counters, study.finals_ai_active_counters
  from public, anon, authenticated;
grant select, insert, update, delete on table study.finals_ai_rate_counters, study.finals_ai_active_counters
  to service_role;

-- Seed active counters from any currently live global/anon-global rows on upgrade (idempotent).
insert into study.finals_ai_active_counters(scope_key, active_count, updated_at)
select
  case
    when scope_key = 'global' or scope_key like 'global:%' then 'global'
    when scope_key = 'anon-global' or scope_key like 'anon-global:%' then 'anon-global'
  end as normalized_scope,
  count(*)::integer,
  (extract(epoch from clock_timestamp()) * 1000)::bigint
from study.finals_ai_active
where (scope_key = 'global' or scope_key like 'global:%'
       or scope_key = 'anon-global' or scope_key like 'anon-global:%')
  and expires_at > (extract(epoch from clock_timestamp()) * 1000)::bigint
group by 1
on conflict (scope_key) do nothing;

-- Ensure both counter rows always exist so every lock path is deterministic.
insert into study.finals_ai_active_counters(scope_key, active_count, updated_at)
values
  ('anon-global', 0, (extract(epoch from clock_timestamp()) * 1000)::bigint),
  ('global', 0, (extract(epoch from clock_timestamp()) * 1000)::bigint)
on conflict (scope_key) do nothing;

-- Dedicated atomic AI admission RPC:
-- 1. Acquires transaction advisory locks ONLY on the caller's user, anon-ip, and ip scopes
--    in deterministic sorted order (no global advisory lock).
-- 2. Enforces per-minute rate limits via atomic fixed-window counter upserts on
--    study.finals_ai_rate_counters keyed by (scope_key, window_start).
-- 3. Enforces global and anon-global concurrency caps via atomic single-row updates on
--    study.finals_ai_active_counters with self-healing expired-lease reconciliation.
-- 4. Rolls back all increments and active lease inserts inside a single subtransaction on denial.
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
  v_bucket integer;
  v_prune_scopes text[];
  v_count bigint;
  v_live bigint;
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

  -- Lock only the caller's user, optional anon-ip, and optional ip scope keys
  -- in deterministic sorted order so unrelated users run in parallel.
  for v_lock_scope in
    select distinct s
    from unnest(array[p_user_scope, p_anon_ip_scope, p_ip_scope]) as s
    where s is not null
    order by s
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_lock_scope, 0));
  end loop;

  v_prune_scopes := array_remove(
    array[p_user_scope, p_anon_ip_scope, p_ip_scope],
    null
  );

  -- Scoped expired-lease pruning for this caller's locked scopes (uses finals_ai_active_scope index).
  -- Caller scopes are user/ip scopes, not global counter scopes; keep global leases out of this path.
  delete from finals_ai_active
  where scope_key = any(v_prune_scopes)
    and expires_at <= p_now
    and scope_key <> 'global' and scope_key not like 'global:%'
    and scope_key <> 'anon-global' and scope_key not like 'anon-global:%';

  -- Bounded incremental cleanup of stale expired rows across all scopes (~1 in 16 calls).
  -- Lock order matches admission/release: non-counter active rows, rate rows, then
  -- active counter rows sorted (anon-global before global), then counter-scoped active
  -- rows. Counter-scoped active rows are never deleted before their counter row lock,
  -- and both counters are reconciled from live rows under those locks to avoid
  -- deadlocks, double-decrements, or undercounts.
  v_bucket := (hashtextextended(p_call_id, 0) & 15)::integer;
  if v_bucket = 0 then
    delete from finals_ai_active
    where ctid in (
      select ctid
      from finals_ai_active
      where expires_at <= p_now
        and scope_key <> 'global' and scope_key not like 'global:%'
        and scope_key <> 'anon-global' and scope_key not like 'anon-global:%'
      order by expires_at
      limit 200
      for update skip locked
    );

    delete from finals_ai_rate_counters
    where ctid in (
      select ctid
      from finals_ai_rate_counters
      where expires_at <= p_now
      order by expires_at
      limit 200
      for update skip locked
    );

    perform active_count
    from finals_ai_active_counters
    where scope_key in ('anon-global', 'global')
    order by scope_key
    for update;

    delete from finals_ai_active
    where ctid in (
      select ctid
      from finals_ai_active
      where expires_at <= p_now
        and (scope_key = 'global' or scope_key like 'global:%'
             or scope_key = 'anon-global' or scope_key like 'anon-global:%')
      order by expires_at
      limit 200
      for update skip locked
    );

    update finals_ai_active_counters c
    set active_count = case c.scope_key
          when 'global' then (
            select count(*)::integer
            from finals_ai_active a
            where (a.scope_key = 'global' or a.scope_key like 'global:%')
              and a.expires_at > p_now
          )
          when 'anon-global' then (
            select count(*)::integer
            from finals_ai_active a
            where (a.scope_key = 'anon-global' or a.scope_key like 'anon-global:%')
              and a.expires_at > p_now
          )
          else c.active_count
        end,
        updated_at = p_now
    where c.scope_key in ('anon-global', 'global');
  end if;

  -- Subtransaction ensures any limit denial atomically rolls back all counter increments
  -- and active lease inserts in this call.
  begin
    -- 1. User scope rate (atomic fixed-window upsert) + concurrency (scoped lock held)
    if p_user_per_minute <= 0 then
      v_denied_scope := 'user';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
    values (p_user_scope, p_window_start, 1, p_admission_expires_at)
    on conflict (scope_key, window_start) do update
      set count = finals_ai_rate_counters.count + 1,
          expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
      where finals_ai_rate_counters.count < p_user_per_minute
    returning count into v_count;

    if not found then
      v_denied_scope := 'user';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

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
      if p_anon_ip_per_minute <= 0 then
        v_denied_scope := 'anon-ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      values (p_anon_ip_scope, p_window_start, 1, p_admission_expires_at)
      on conflict (scope_key, window_start) do update
        set count = finals_ai_rate_counters.count + 1,
            expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
        where finals_ai_rate_counters.count < p_anon_ip_per_minute
      returning count into v_count;

      if not found then
        v_denied_scope := 'anon-ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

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
      if p_ip_per_minute <= 0 then
        v_denied_scope := 'ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      values (p_ip_scope, p_window_start, 1, p_admission_expires_at)
      on conflict (scope_key, window_start) do update
        set count = finals_ai_rate_counters.count + 1,
            expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
        where finals_ai_rate_counters.count < p_ip_per_minute
      returning count into v_count;

      if not found then
        v_denied_scope := 'ip';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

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

    -- 4. Optional anonymous global scope rate + concurrency (atomic single-row counters)
    if p_anon_global_per_minute is not null then
      if p_anon_global_per_minute <= 0 then
        v_denied_scope := 'anon-global';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      values ('anon-global', p_window_start, 1, p_admission_expires_at)
      on conflict (scope_key, window_start) do update
        set count = finals_ai_rate_counters.count + 1,
            expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
        where finals_ai_rate_counters.count < p_anon_global_per_minute
      returning count into v_count;

      if not found then
        v_denied_scope := 'anon-global';
        v_denied_kind := 'rate';
        raise exception using errcode = 'P0001';
      end if;

      if p_anon_global_concurrent <= 0 then
        v_denied_scope := 'anon-global';
        v_denied_kind := 'concurrency';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_active_counters(scope_key, active_count, updated_at)
      values ('anon-global', 1, p_now)
      on conflict (scope_key) do update
        set active_count = finals_ai_active_counters.active_count + 1,
            updated_at = p_now
        where finals_ai_active_counters.active_count < p_anon_global_concurrent
      returning active_count into v_count;

      if not found then
        -- Self-healing reconciliation if expired leases were not explicitly released.
        perform active_count
        from finals_ai_active_counters
        where scope_key = 'anon-global'
        for update;

        delete from finals_ai_active
        where (scope_key = 'anon-global' or scope_key like 'anon-global:%')
          and expires_at <= p_now;

        select count(*) into v_live
        from finals_ai_active
        where (scope_key = 'anon-global' or scope_key like 'anon-global:%')
          and expires_at > p_now;

        if v_live >= p_anon_global_concurrent then
          v_denied_scope := 'anon-global';
          v_denied_kind := 'concurrency';
          raise exception using errcode = 'P0001';
        end if;

        update finals_ai_active_counters
        set active_count = v_live::integer + 1,
            updated_at = p_now
        where scope_key = 'anon-global';
      end if;

      insert into finals_ai_active(call_id, scope_key, expires_at)
      values (p_call_id, 'anon-global', p_active_expires_at);
    end if;

    -- 5. Global scope rate + concurrency (atomic single-row counters)
    if p_global_per_minute <= 0 then
      v_denied_scope := 'global';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
    values ('global', p_window_start, 1, p_admission_expires_at)
    on conflict (scope_key, window_start) do update
      set count = finals_ai_rate_counters.count + 1,
          expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
      where finals_ai_rate_counters.count < p_global_per_minute
    returning count into v_count;

    if not found then
      v_denied_scope := 'global';
      v_denied_kind := 'rate';
      raise exception using errcode = 'P0001';
    end if;

    if p_global_concurrent <= 0 then
      v_denied_scope := 'global';
      v_denied_kind := 'concurrency';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_active_counters(scope_key, active_count, updated_at)
    values ('global', 1, p_now)
    on conflict (scope_key) do update
      set active_count = finals_ai_active_counters.active_count + 1,
          updated_at = p_now
      where finals_ai_active_counters.active_count < p_global_concurrent
    returning active_count into v_count;

    if not found then
      -- Self-healing reconciliation if expired leases were not explicitly released.
      perform active_count
      from finals_ai_active_counters
      where scope_key = 'global'
      for update;

      delete from finals_ai_active
      where (scope_key = 'global' or scope_key like 'global:%')
        and expires_at <= p_now;

      select count(*) into v_live
      from finals_ai_active
      where (scope_key = 'global' or scope_key like 'global:%')
        and expires_at > p_now;

      if v_live >= p_global_concurrent then
        v_denied_scope := 'global';
        v_denied_kind := 'concurrency';
        raise exception using errcode = 'P0001';
      end if;

      update finals_ai_active_counters
      set active_count = v_live::integer + 1,
          updated_at = p_now
      where scope_key = 'global';
    end if;

    insert into finals_ai_active(call_id, scope_key, expires_at)
    values (p_call_id, 'global', p_active_expires_at);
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

-- Dedicated idempotent AI lease release RPC.
create or replace function public.release_ai_call(p_call_id text) returns void
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
begin
  if p_call_id is null then
    return;
  end if;

  -- Release non-counter scopes first; they never touch active counter rows.
  delete from finals_ai_active
  where call_id = p_call_id
    and scope_key <> 'global' and scope_key not like 'global:%'
    and scope_key <> 'anon-global' and scope_key not like 'anon-global:%';

  -- Lock only affected active counter rows in deterministic sorted order before
  -- deleting global/anon-global leases, matching admit cleanup/self-heal lock order.
  perform 1
  from finals_ai_active_counters c
  where c.scope_key in (
    select distinct case
      when a.scope_key = 'global' or a.scope_key like 'global:%' then 'global'
      when a.scope_key = 'anon-global' or a.scope_key like 'anon-global:%' then 'anon-global'
    end
    from finals_ai_active a
    where a.call_id = p_call_id
  )
  order by c.scope_key
  for update;

  with deleted as (
    delete from finals_ai_active
    where call_id = p_call_id
      and (scope_key = 'global' or scope_key like 'global:%'
           or scope_key = 'anon-global' or scope_key like 'anon-global:%')
    returning case
      when scope_key = 'global' or scope_key like 'global:%' then 'global'
      when scope_key = 'anon-global' or scope_key like 'anon-global:%' then 'anon-global'
    end as counter_scope
  ),
  counts as (
    select counter_scope, count(*)::integer as n
    from deleted
    where counter_scope is not null
    group by counter_scope
  )
  update finals_ai_active_counters c
  set active_count = greatest(0, c.active_count - counts.n),
      updated_at = (extract(epoch from clock_timestamp()) * 1000)::bigint
  from counts
  where c.scope_key = counts.counter_scope;
end
$$;

revoke all on function public.release_ai_call(text) from public, anon, authenticated;
grant execute on function public.release_ai_call(text) to service_role;

-- public.study_batch: removes the global admission advisory lock while
-- preserving the 0004 guest quota / question report admission marker lock,
-- SQL allowlist guard, linear jsonb[] accumulation, and lexical CTE /
-- RETURNING classifier for all non-admission study queries.
create or replace function public.study_batch(statements jsonb) returns jsonb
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
begin
  if jsonb_array_length(statements) > 500 then
    raise exception 'Batch too large';
  end if;

  -- Preserve the transaction-scoped guest quota / report admission lock marker
  -- from migration 202612180004_transactions.sql. This must also trigger for
  -- no-op INSERT ... WHERE FALSE statements used by guestQuotaLock().
  if statements::text like '%INSERT INTO finals_ai_admissions%' then
    perform pg_advisory_xact_lock(290010);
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

revoke all on function public.study_batch(jsonb) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb) to service_role;
