create or replace function public.hybrid_search_pages(
  course_id text default null,
  keywords text default '',
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 30,
  course_ids text[] default null,
  excluded_purposes text[] default null
)
returns table(course text, document_id text, page int, purpose text, body text, score float8)
language sql stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
  with semantic as (
    select c.course, c.document_id, c.page, c.embedding <=> query_vector as distance
    from public.chunks c
    where query_vector is not null
      and c.embedding is not null
      and (course_id is null or c.course = course_id)
      and (course_ids is null or c.course = any(course_ids))
      and (doc_ids is null or c.document_id = any(doc_ids))
    order by c.embedding <=> query_vector
    limit 100
  ),
  lex as (
    select p.course, p.document_id, p.page, ts_rank_cd(p.search, q.query) as weight
    from public.pages p
    cross join (
      select websearch_to_tsquery('english', coalesce(keywords, '')) as query
    ) q
    where coalesce(btrim(keywords), '') <> ''
      and q.query <> ''::tsquery
      and (course_id is null or p.course = course_id)
      and (course_ids is null or p.course = any(course_ids))
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (excluded_purposes is null or not (p.purpose = any(excluded_purposes)))
      and p.search @@ q.query
    order by weight desc
    limit 100
  ),
  ranks as (
    select s.course, s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
    from semantic s
    group by 1, 2, 3
    union all
    select l.course, l.document_id, l.page, row_number() over (order by l.weight desc) as pos
    from lex l
  ),
  fused as materialized (
    select r.course, r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2, 3
    order by 4 desc, 1, 2, 3
    limit greatest(1, least(limit_count, 100))
  )
  select p.course, p.document_id, p.page, p.purpose, p.body, f.score
  from fused f
  join public.pages p
    on p.course = f.course and p.document_id = f.document_id and p.page = f.page
  where (excluded_purposes is null or not (p.purpose = any(excluded_purposes)))
    and btrim(p.body) <> ''
  order by f.score desc, p.course, p.document_id, p.page
$$;

revoke all on function public.hybrid_search_pages(text, text, halfvec(512), text[], int, text[], text[]) from public, anon, authenticated;
grant execute on function public.hybrid_search_pages(text, text, halfvec(512), text[], int, text[], text[]) to service_role;

create or replace function public.fetch_pages(
  course_id text,
  pairs jsonb,
  excluded_purposes text[] default null
)
returns table(document_id text, page int, purpose text, body text)
language sql stable
set search_path = public
as $$
  with requested as (
    select distinct t.document_id, t.page
    from jsonb_to_recordset(coalesce(pairs, '[]'::jsonb)) as t(document_id text, page int)
    where t.document_id is not null and t.page is not null and t.page > 0
  )
  select p.document_id, p.page, p.purpose, p.body
  from requested r
  join public.pages p
    on p.course = course_id and p.document_id = r.document_id and p.page = r.page
  where excluded_purposes is null or not (p.purpose = any(excluded_purposes))
  order by p.document_id, p.page
$$;

revoke all on function public.fetch_pages(text, jsonb, text[]) from public, anon, authenticated;
grant execute on function public.fetch_pages(text, jsonb, text[]) to service_role;

create or replace function public.corpus_status(course_id text)
returns table(documents int, pages int, searchable int, chunks int, embedded int)
language sql stable
set search_path = public
as $$
  select
    (select count(*)::int from public.documents d where d.course = course_id),
    (select count(*)::int from public.pages p where p.course = course_id),
    (select count(*)::int from public.pages p where p.course = course_id and p.purpose <> 'noncontent' and btrim(p.body, E' \t\r\n') <> ''),
    (select count(*)::int from public.chunks c where c.course = course_id),
    (select count(*)::int from public.chunks c where c.course = course_id and c.embedding is not null)
  where exists (select 1 from public.courses c where c.id = course_id and btrim(coalesce(c.revision, '')) <> '')
$$;

revoke all on function public.corpus_status(text) from public, anon, authenticated;
grant execute on function public.corpus_status(text) to service_role;
