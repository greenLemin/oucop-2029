-- Store chat_history_vectors embeddings in compact bytea (values_bin) instead of
-- 1,024-element jsonb integer arrays, backfill existing rows cleanly, and add a
-- status/updated_at index on finals_question_reports for bounded retention sweeps.

alter table study.chat_history_vectors
  add column if not exists values_bin bytea;

alter table study.chat_history_vectors
  alter column "values" set default '[]'::jsonb;

update study.chat_history_vectors
set
  values_bin = (
    select decode(
      string_agg(lpad(to_hex((elem)::int), 2, '0'), '' order by ord),
      'hex'
    )
    from jsonb_array_elements_text("values") with ordinality as t(elem, ord)
  ),
  "values" = '[]'::jsonb
where values_bin is null
  and "values" is not null
  and jsonb_typeof("values") = 'array'
  and jsonb_array_length("values") > 0;

create index if not exists finals_question_reports_status_updated
  on study.finals_question_reports (status, updated_at);
