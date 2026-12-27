-- Fold finals_ai_calls usage logging and optional 30-day retention cleanup
-- into public.admit_ai_call so admitted AI calls complete admission + usage
-- logging in a single database round-trip without extra serial queries.

drop function if exists public.admit_ai_call(
  text, text, integer, integer, text, integer, integer, integer, integer, bigint, bigint, bigint, bigint,
  text, integer, integer, integer, integer
);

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
  p_anon_global_concurrent integer default null,
  p_user_id text default null,
  p_day text default null,
  p_pool text default null,
  p_cutoff_day text default null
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

  -- Bounded incremental cleanup of stale expired rows (~1 in 16 calls). Only
  -- non-counter active rows and rate rows are pruned here. Counter-scoped active
  -- rows are excluded: a partial delete plus live-row recompute would leave
  -- expired rows uncounted while release_ai_call could still delete and decrement
  -- them, causing an undercount and over-cap admission. Counter-scoped expired
  -- rows are instead deleted in full under the counter row lock by self-heal
  -- reconciliation (or decremented exactly once by release_ai_call).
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

  -- Admission succeeded: run optional 30-day retention cleanup and log daily usage
  -- inside the same transaction.
  if p_cutoff_day is not null then
    delete from finals_ai_calls where day < p_cutoff_day;
  end if;

  if p_user_id is not null and p_day is not null and p_pool is not null then
    insert into finals_ai_calls(id, user_id, day, pool)
    values (p_call_id, p_user_id, p_day, p_pool)
    on conflict (id) do nothing;
  end if;

  return jsonb_build_object('admitted', true);
end
$$;

revoke all on function public.admit_ai_call(
  text, text, integer, integer, text, integer, integer, integer, integer, bigint, bigint, bigint, bigint,
  text, integer, integer, integer, integer,
  text, text, text, text
) from public, anon, authenticated;
grant execute on function public.admit_ai_call(
  text, text, integer, integer, text, integer, integer, integer, integer, bigint, bigint, bigint, bigint,
  text, integer, integer, integer, integer,
  text, text, text, text
) to service_role;
