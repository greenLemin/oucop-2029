-- Repair hybrid RAG full-text stemming, hybrid_search query plan, and indexed
-- chat full-text search without modifying existing public.chunks embeddings.

-- 1. Switch public.pages.search from 'simple' to 'english' and rebuild GIN index.
alter table public.pages drop column if exists search;
alter table public.pages
  add column search tsvector generated always as (to_tsvector('english', body)) stored;
create index if not exists pages_search on public.pages using gin(search);

-- 2. Update public.hybrid_search to use 'english' stemming, preserve
--    hnsw.iterative_scan='relaxed_order', handle empty keywords cleanly, and
--    materialize LIMIT in the fused CTE before any join to public.pages.
create or replace function public.hybrid_search(
  course_id text,
  keywords text,
  query_vector extensions.halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 30
)
returns table(document_id text, page int, score float8)
language sql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
  with semantic as (
    select c.document_id, c.page, c.embedding <=> query_vector as distance
    from public.chunks c
    where c.course = course_id
      and query_vector is not null
      and c.embedding is not null
      and (doc_ids is null or c.document_id = any(doc_ids))
    order by c.embedding <=> query_vector
    limit 150
  ),
  lex as (
    select p.document_id, p.page, ts_rank_cd(p.search, q.query) as weight
    from public.pages p
    cross join (
      select websearch_to_tsquery('english', coalesce(keywords, '')) as query
    ) q
    where coalesce(btrim(keywords), '') <> ''
      and q.query <> ''::tsquery
      and p.course = course_id
      and (doc_ids is null or p.document_id = any(doc_ids))
      and p.search @@ q.query
    order by weight desc
    limit 150
  ),
  ranks as (
    select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
    from semantic s
    group by 1, 2
    union all
    select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
    from lex l
  ),
  fused as materialized (
    select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2
    order by 3 desc
    limit greatest(1, least(limit_count, 100))
  )
  select f.document_id, f.page, f.score
  from fused f
$$;

revoke all on function public.hybrid_search(text, text, extensions.halfvec, text[], int) from public, anon, authenticated;
grant execute on function public.hybrid_search(text, text, extensions.halfvec, text[], int) to service_role;

-- 3. Add stored English tsvector columns and GIN indexes on study chat tables.
alter table study.chat_messages
  add column if not exists search tsvector generated always as (to_tsvector('english', text)) stored;
create index if not exists chat_messages_search_idx on study.chat_messages using gin(search);

alter table study.chat_attachment_chunks
  add column if not exists search tsvector generated always as (to_tsvector('english', content)) stored;
create index if not exists chat_attachment_chunks_search_idx on study.chat_attachment_chunks using gin(search);
