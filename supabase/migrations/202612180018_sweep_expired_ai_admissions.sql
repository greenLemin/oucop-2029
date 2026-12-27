-- Atomic AI storage sweep RPC for hourly storage GC.
-- Locks study.finals_ai_active_counters in alphabetical scope_key order
-- ('anon-global', then 'global') matching release_ai_call, deletes all expired
-- counter-scoped leases under those locks while reconciling active_count to the
-- exact live row count, and deletes bounded batches (FOR UPDATE SKIP LOCKED) of
-- expired non-counter active leases, legacy admissions, fixed-window rate
-- counters, and 30-day-old finals_ai_calls rows.

create or replace function public.sweep_expired_ai_admissions(
  p_now bigint,
  p_batch_size integer default 200,
  p_dry_run boolean default false,
  p_calls_cutoff_day text default null
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_batch_size integer;
  v_dry_run boolean := coalesce(p_dry_run, false);
  v_cutoff_day text;
  v_deleted_admissions integer := 0;
  v_deleted_active_counter integer := 0;
  v_deleted_active_other integer := 0;
  v_deleted_rate_counters integer := 0;
  v_deleted_calls integer := 0;
  v_live_anon_global integer := 0;
  v_live_global integer := 0;
begin
  if p_now is null then
    raise exception 'Invalid sweep parameters';
  end if;

  v_batch_size := greatest(1, least(10000, coalesce(p_batch_size, 200)));
  v_cutoff_day := coalesce(
    nullif(btrim(p_calls_cutoff_day), ''),
    to_char(
      (to_timestamp((p_now - 2592000000::bigint) / 1000.0) at time zone 'America/Chicago')::date,
      'YYYY-MM-DD'
    )
  );

  if v_dry_run then
    select count(*)::integer into v_deleted_admissions
    from (
      select 1
      from finals_ai_admissions
      where expires_at <= p_now
      limit v_batch_size
    ) as limited;

    select count(*)::integer into v_deleted_active_counter
    from finals_ai_active
    where expires_at <= p_now
      and (scope_key = 'global' or scope_key like 'global:%'
           or scope_key = 'anon-global' or scope_key like 'anon-global:%');

    select count(*)::integer into v_deleted_active_other
    from (
      select 1
      from finals_ai_active
      where expires_at <= p_now
        and scope_key <> 'global' and scope_key not like 'global:%'
        and scope_key <> 'anon-global' and scope_key not like 'anon-global:%'
      limit v_batch_size
    ) as limited;

    select count(*)::integer into v_deleted_rate_counters
    from (
      select 1
      from finals_ai_rate_counters
      where expires_at <= p_now
      limit v_batch_size
    ) as limited;

    select count(*)::integer into v_deleted_calls
    from (
      select 1
      from finals_ai_calls
      where day < v_cutoff_day
      limit v_batch_size
    ) as limited;

    return jsonb_build_object(
      'finals_ai_admissions', v_deleted_admissions,
      'finals_ai_active', v_deleted_active_counter + v_deleted_active_other,
      'finals_ai_rate_counters', v_deleted_rate_counters,
      'finals_ai_calls', v_deleted_calls,
      'dry_run', true,
      'has_more', false
    );
  end if;

  -- Lock counter rows in alphabetical scope_key order ('anon-global', then 'global')
  -- matching release_ai_call so concurrent admissions and releases cannot deadlock.
  perform 1
  from finals_ai_active_counters
  where scope_key in ('anon-global', 'global')
  order by scope_key
  for update;

  -- Delete all expired counter-scoped leases under the counter locks, then
  -- reconcile active_count to the exact remaining live row count for each scope.
  delete from finals_ai_active
  where expires_at <= p_now
    and (scope_key = 'global' or scope_key like 'global:%'
         or scope_key = 'anon-global' or scope_key like 'anon-global:%');
  get diagnostics v_deleted_active_counter = row_count;

  select
    count(*) filter (where scope_key = 'anon-global' or scope_key like 'anon-global:%')::integer,
    count(*) filter (where scope_key = 'global' or scope_key like 'global:%')::integer
  into v_live_anon_global, v_live_global
  from finals_ai_active
  where expires_at > p_now
    and (scope_key = 'global' or scope_key like 'global:%'
         or scope_key = 'anon-global' or scope_key like 'anon-global:%');

  update finals_ai_active_counters
  set active_count = case scope_key
        when 'anon-global' then v_live_anon_global
        when 'global' then v_live_global
      end,
      updated_at = p_now
  where scope_key in ('anon-global', 'global')
    and (
      active_count <> case scope_key
        when 'anon-global' then v_live_anon_global
        when 'global' then v_live_global
      end
      or v_deleted_active_counter > 0
    );

  -- Bounded batch deletes for expired non-counter active leases, legacy
  -- admissions, expired fixed-window rate counters, and 30-day-old call logs.
  delete from finals_ai_active
  where ctid in (
    select ctid
    from finals_ai_active
    where expires_at <= p_now
      and scope_key <> 'global' and scope_key not like 'global:%'
      and scope_key <> 'anon-global' and scope_key not like 'anon-global:%'
    order by expires_at
    limit v_batch_size
    for update skip locked
  );
  get diagnostics v_deleted_active_other = row_count;

  delete from finals_ai_admissions
  where ctid in (
    select ctid
    from finals_ai_admissions
    where expires_at <= p_now
    order by expires_at
    limit v_batch_size
    for update skip locked
  );
  get diagnostics v_deleted_admissions = row_count;

  delete from finals_ai_rate_counters
  where ctid in (
    select ctid
    from finals_ai_rate_counters
    where expires_at <= p_now
    order by expires_at
    limit v_batch_size
    for update skip locked
  );
  get diagnostics v_deleted_rate_counters = row_count;

  delete from finals_ai_calls
  where ctid in (
    select ctid
    from finals_ai_calls
    where day < v_cutoff_day
    order by day
    limit v_batch_size
    for update skip locked
  );
  get diagnostics v_deleted_calls = row_count;

  return jsonb_build_object(
    'finals_ai_admissions', v_deleted_admissions,
    'finals_ai_active', v_deleted_active_counter + v_deleted_active_other,
    'finals_ai_rate_counters', v_deleted_rate_counters,
    'finals_ai_calls', v_deleted_calls,
    'dry_run', false,
    'has_more', (
      v_deleted_admissions >= v_batch_size
      or v_deleted_active_other >= v_batch_size
      or v_deleted_rate_counters >= v_batch_size
      or v_deleted_calls >= v_batch_size
    )
  );
end
$$;

revoke all on function public.sweep_expired_ai_admissions(bigint, integer, boolean, text)
  from public, anon, authenticated;
grant execute on function public.sweep_expired_ai_admissions(bigint, integer, boolean, text)
  to service_role;
