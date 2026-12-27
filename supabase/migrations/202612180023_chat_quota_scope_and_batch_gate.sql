-- Add explicit stored generated quota scope columns (quota_tier, quota_account),
-- supporting B-tree indexes across chat tables, and a single transaction-local
-- pre-check gate parameter in public.study_batch.

alter table study.chat_threads
  add column if not exists quota_tier text generated always as (
    case
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'account' then 'tutor-account'
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'guest' then 'guest'
      else 'private-chat'
    end
  ) stored not null,
  add column if not exists quota_account text generated always as (
    case
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'account'
        then substr(owner_id, length(split_part(owner_id, ':', 1)) + length(split_part(owner_id, ':', 2)) + 11)
      else owner_id
    end
  ) stored not null;

alter table study.chat_skills
  add column if not exists quota_tier text generated always as (
    case
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'account' then 'tutor-account'
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'guest' then 'guest'
      else 'private-chat'
    end
  ) stored not null,
  add column if not exists quota_account text generated always as (
    case
      when split_part(owner_id, ':', 1) = 'tutor' and split_part(owner_id, ':', 3) = 'account'
        then substr(owner_id, length(split_part(owner_id, ':', 1)) + length(split_part(owner_id, ':', 2)) + 11)
      else owner_id
    end
  ) stored not null;

alter table study.chat_attachments
  add column if not exists quota_tier text generated always as (
    case
      when split_part(user_id, ':', 1) = 'tutor' and split_part(user_id, ':', 3) = 'account' then 'tutor-account'
      when split_part(user_id, ':', 1) = 'tutor' and split_part(user_id, ':', 3) = 'guest' then 'guest'
      else 'private-chat'
    end
  ) stored not null,
  add column if not exists quota_account text generated always as (
    case
      when split_part(user_id, ':', 1) = 'tutor' and split_part(user_id, ':', 3) = 'account'
        then substr(user_id, length(split_part(user_id, ':', 1)) + length(split_part(user_id, ':', 2)) + 11)
      else user_id
    end
  ) stored not null;

create index if not exists chat_threads_quota_scope
  on study.chat_threads (quota_tier, quota_account);

create index if not exists chat_threads_quota_tier_updated
  on study.chat_threads (quota_tier, updated_at);

create index if not exists chat_skills_quota_scope
  on study.chat_skills (quota_tier, quota_account);

create index if not exists chat_attachments_quota_scope_status
  on study.chat_attachments (quota_tier, quota_account, status);

create index if not exists chat_attachments_user
  on study.chat_attachments (user_id);

create index if not exists chat_runs_owner
  on study.chat_runs (owner_id);

create index if not exists chat_quizzes_thread
  on study.chat_quizzes (thread_id);

create index if not exists chat_quizzes_owner
  on study.chat_quizzes (owner_id);

-- Drop legacy 2-argument overload so public.study_batch(jsonb, text[] default null, jsonb default null)
-- resolves unambiguously for 1-, 2-, and 3-argument callers.
drop function if exists public.study_batch(jsonb, text[]);

-- public.study_batch: acquires domain-scoped transaction advisory locks from lock_keys
-- in deterministic sorted order, optionally evaluates a single read-only pre-check gate
-- once before executing mutating statements (skipping mutations when the gate returns 0 rows),
-- and preserves the SQL allowlist guard, linear jsonb[] accumulation, and lexical classifier.
create or replace function public.study_batch(
  statements jsonb,
  lock_keys text[] default null,
  gate jsonb default null
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, study
as $study_batch$
declare
  item jsonb;
  query text;
  args jsonb;
  gate_query text;
  gate_args jsonb;
  gate_passed boolean := true;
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

  if gate is not null and gate <> 'null'::jsonb then
    if jsonb_typeof(gate) <> 'object' then
      raise exception 'Invalid study operation';
    end if;
    gate_query := coalesce(btrim(gate->>'query', E' \n\r\t'), '');
    gate_args := gate->'args';
    if gate_query !~* '^select\s' or
       gate_query ~ '(;|--|/\*)' or
       gate_query !~* '\m(finals_[a-z_]+|chat_[a-z_]+|storage_gc_[a-z_]+)\M'
    then
      raise exception 'Invalid study operation';
    end if;

    gate_passed := false;
    for rec in execute gate_query using gate_args loop
      gate_passed := true;
      exit;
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

    if not gate_passed and query !~* '^select\s' then
      result_items := array_append(
        result_items,
        jsonb_build_object(
          'results', '[]'::jsonb,
          'meta', jsonb_build_object('changes', 0),
          'success', true
        )
      );
      continue;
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

revoke all on function public.study_batch(jsonb, text[], jsonb) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb, text[], jsonb) to service_role;
