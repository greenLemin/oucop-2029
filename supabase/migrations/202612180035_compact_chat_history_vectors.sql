-- Clear legacy jsonb "values" arrays on rows already backfilled into compact
-- pgvector(256) storage by 202612180032_chat_history_vectors_pgvector.sql to
-- reclaim ~12x per-row storage bloat, and add a status/updated_at index on
-- finals_question_reports for bounded retention sweeps.

update study.chat_history_vectors
set "values" = '[]'::jsonb
where embedding is not null
  and "values" is not null
  and jsonb_typeof("values") = 'array'
  and jsonb_array_length("values") > 0;

create index if not exists finals_question_reports_status_updated
  on study.finals_question_reports (status, updated_at);
