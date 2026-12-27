-- Add missing indexes on hot study.* query patterns and migrate guest question
-- report admission/refund onto study.finals_ai_rate_counters with scoped locks.

create index if not exists finals_question_reports_reporter_created_at
  on study.finals_question_reports (reporter_id, created_at);

create index if not exists finals_question_corrections_report_id
  on study.finals_question_corrections (report_id)
  where report_id is not null;

create index if not exists finals_attempts_course_submitted_id
  on study.finals_attempts (course, id)
  where submitted_at is not null;

-- Receipt table enabling idempotent counter refunds for guest question reports.
create table if not exists study.finals_guest_report_admissions (
  call_id text primary key,
  ip_scope text,
  global_scope text not null,
  window_start bigint not null,
  expires_at bigint not null
);

create index if not exists finals_guest_report_admissions_expires_at
  on study.finals_guest_report_admissions (expires_at);

revoke all on table study.finals_guest_report_admissions
  from public, anon, authenticated;
grant select, insert, update, delete on table study.finals_guest_report_admissions
  to service_role;

-- Atomic guest question report admission using study.finals_ai_rate_counters
-- without acquiring the legacy global advisory lock (290010).
create or replace function public.admit_guest_report(
  p_call_id text,
  p_ip_scope text,
  p_ip_limit integer,
  p_global_scope text,
  p_global_limit integer,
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
  v_count bigint;
  v_denied_scope text;
begin
  if p_call_id is null or p_global_scope is null then
    raise exception 'Invalid guest report admission parameters';
  end if;
  if p_ip_scope is not null and p_ip_limit is null then
    raise exception 'Invalid guest report IP limit';
  end if;

  if p_ip_scope is not null then
    perform pg_advisory_xact_lock(hashtextextended(p_ip_scope, 0));
  end if;

  -- Bounded incremental expiry pruning (~1 in 16 calls).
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

    delete from finals_guest_report_admissions
    where ctid in (
      select ctid
      from finals_guest_report_admissions
      where expires_at <= p_now
      order by expires_at
      limit 200
      for update skip locked
    );
  end if;

  begin
    if p_ip_scope is not null then
      if p_ip_limit <= 0 then
        v_denied_scope := 'ip';
        raise exception using errcode = 'P0001';
      end if;

      insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      values (p_ip_scope, p_window_start, 1, p_expires_at)
      on conflict (scope_key, window_start) do update
        set count = finals_ai_rate_counters.count + 1,
            expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
        where finals_ai_rate_counters.count < p_ip_limit
      returning count into v_count;

      if not found then
        v_denied_scope := 'ip';
        raise exception using errcode = 'P0001';
      end if;
    end if;

    if p_global_limit is null or p_global_limit <= 0 then
      v_denied_scope := 'global';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_ai_rate_counters(scope_key, window_start, count, expires_at)
    values (p_global_scope, p_window_start, 1, p_expires_at)
    on conflict (scope_key, window_start) do update
      set count = finals_ai_rate_counters.count + 1,
          expires_at = greatest(finals_ai_rate_counters.expires_at, excluded.expires_at)
      where finals_ai_rate_counters.count < p_global_limit
    returning count into v_count;

    if not found then
      v_denied_scope := 'global';
      raise exception using errcode = 'P0001';
    end if;

    insert into finals_guest_report_admissions(call_id, ip_scope, global_scope, window_start, expires_at)
    values (p_call_id, p_ip_scope, p_global_scope, p_window_start, p_expires_at);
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

revoke all on function public.admit_guest_report(
  text, text, integer, text, integer, bigint, bigint, bigint
) from public, anon, authenticated;
grant execute on function public.admit_guest_report(
  text, text, integer, text, integer, bigint, bigint, bigint
) to service_role;

-- Idempotent companion refund RPC for guest question report admissions.
create or replace function public.refund_guest_report(p_call_id text) returns boolean
language plpgsql
security invoker
set search_path = pg_catalog, study
as $$
declare
  v_receipt record;
  v_scope text;
begin
  if p_call_id is null then
    return false;
  end if;

  delete from finals_guest_report_admissions
  where call_id = p_call_id
  returning ip_scope, global_scope, window_start
  into v_receipt;

  if not found then
    return false;
  end if;

  for v_scope in
    select distinct s
    from unnest(array[v_receipt.ip_scope, v_receipt.global_scope]) as s
    where s is not null
    order by s
  loop
    update finals_ai_rate_counters
    set count = greatest(0, count - 1)
    where scope_key = v_scope
      and window_start = v_receipt.window_start;
  end loop;

  return true;
end
$$;

revoke all on function public.refund_guest_report(text) from public, anon, authenticated;
grant execute on function public.refund_guest_report(text) to service_role;
