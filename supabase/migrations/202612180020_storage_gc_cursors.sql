-- Persist R2 storage GC scan cursors per prefix and index object_key / result_key
-- columns used during daily R2 reconciliation active-reference lookups.

create table if not exists study.storage_gc_cursors (
  prefix text primary key not null,
  cursor text,
  updated_at bigint not null,
  last_completed_at bigint,
  pages_scanned bigint not null default 0
);

revoke all on table study.storage_gc_cursors
  from public, anon, authenticated;
grant select, insert, update, delete on table study.storage_gc_cursors
  to service_role;

create index if not exists chat_attachments_object_key
  on study.chat_attachments (object_key);

create index if not exists chat_vector_shards_object_key
  on study.chat_vector_shards (object_key);

create index if not exists finals_guest_steps_result_key
  on study.finals_guest_steps (result_key)
  where result_key is not null;

-- Update public.study_batch table allowlist to permit study.storage_gc_cursors
-- while preserving migration 0013's exact lock, classifier, and security rules.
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

revoke all on function public.study_batch(jsonb) from public, anon, authenticated;
grant execute on function public.study_batch(jsonb) to service_role;
