set search_path = public, extensions;

-- Lightweight corpus status counts without downloading public.pages rows.
create or replace function public.corpus_status(course_id text)
returns table(
  documents int,
  pages int,
  searchable int,
  chunks int,
  embedded int
)
language sql
stable
set search_path = public
as $$
  select
    (select count(*)::int from public.documents d where d.course = c.id) as documents,
    (select count(*)::int from public.pages p where p.course = c.id) as pages,
    (select count(*)::int from public.pages p where p.course = c.id and p.purpose <> 'noncontent' and btrim(p.body) <> '') as searchable,
    (select count(*)::int from public.chunks ch where ch.course = c.id) as chunks,
    (select count(*)::int from public.chunks ch where ch.course = c.id and ch.embedding is not null) as embedded
  from public.courses c
  where c.id = course_id
    and btrim(coalesce(c.revision, '')) <> '';
$$;
revoke all on function public.corpus_status(text) from public, anon, authenticated;
grant execute on function public.corpus_status(text) to service_role;

-- Exact primary-key batch lookup on pages_pkey (course, document_id, page).
create or replace function public.corpus_pages_by_keys(
  course_id text,
  page_keys jsonb
)
returns table(
  document_id text,
  page int,
  purpose text,
  body text
)
language sql
stable
set search_path = public
as $$
  with requested as (
    select distinct
      k->>'documentId' as document_id,
      (k->>'page')::int as page
    from jsonb_array_elements(coalesce(page_keys, '[]'::jsonb)) as k
    where k->>'documentId' is not null
      and (k->>'page') ~ '^[1-9][0-9]*$'
  )
  select p.document_id, p.page, p.purpose, p.body
  from requested r
  join public.pages p
    on p.course = course_id
   and p.document_id = r.document_id
   and p.page = r.page
  order by p.document_id, p.page;
$$;
revoke all on function public.corpus_pages_by_keys(text, jsonb) from public, anon, authenticated;
grant execute on function public.corpus_pages_by_keys(text, jsonb) to service_role;

-- Bounded candidate-page search built on public.hybrid_search (GIN dual FTS +
-- HNSW semantic RRF), unioned with explicitly requested verified/anchor pages,
-- requested page numbers, and optional bounded scoped-document fallbacks.
create or replace function public.search_course_pages(
  course_id text,
  keywords text default '',
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 60,
  allowed_purposes text[] default array['teaching','reference','formula'],
  extra_pages jsonb default '[]'::jsonb,
  requested_page int default null,
  include_scoped_fallback boolean default false
)
returns table(
  document_id text,
  page int,
  purpose text,
  body text,
  score float8
)
language sql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
  with params as (
    select greatest(1, least(coalesce(limit_count, 60), 100)) as lim
  ),
  hits as (
    select h.document_id, h.page, h.score
    from params,
      lateral public.hybrid_search(
        course_id,
        coalesce(keywords, ''),
        query_vector,
        doc_ids,
        params.lim,
        allowed_purposes
      ) h
    where btrim(coalesce(keywords, '')) <> ''
       or query_vector is not null
  ),
  explicit as (
    select distinct
      k->>'documentId' as document_id,
      (k->>'page')::int as page,
      0::float8 as score
    from jsonb_array_elements(coalesce(extra_pages, '[]'::jsonb)) as k
    where k->>'documentId' is not null
      and (k->>'page') ~ '^[1-9][0-9]*$'
  ),
  page_match as (
    select p.document_id, p.page, 0::float8 as score
    from public.pages p
    where requested_page is not null
      and requested_page > 0
      and doc_ids is not null
      and p.course = course_id
      and p.document_id = any(doc_ids)
      and p.page = requested_page
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
  ),
  scoped_ranked as (
    select
      p.document_id,
      p.page,
      0::float8 as score,
      row_number() over (partition by p.document_id order by p.page asc) as rn
    from public.pages p
    where include_scoped_fallback
      and doc_ids is not null
      and p.course = course_id
      and p.document_id = any(doc_ids)
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
  ),
  scoped_fallback as (
    select s.document_id, s.page, s.score
    from scoped_ranked s, params
    where s.rn <= 12
    order by s.rn asc, s.document_id asc, s.page asc
    limit (select lim from params)
  ),
  combined as (
    select document_id, page, max(score) as score
    from (
      select document_id, page, score from hits
      union all
      select document_id, page, score from explicit
      union all
      select document_id, page, score from page_match
      union all
      select document_id, page, score from scoped_fallback
    ) u
    group by document_id, page
  )
  select p.document_id, p.page, p.purpose, p.body, c.score
  from combined c
  join public.pages p
    on p.course = course_id
   and p.document_id = c.document_id
   and p.page = c.page
  where p.purpose <> 'noncontent'
    and btrim(p.body) <> ''
  order by c.score desc, p.document_id asc, p.page asc;
$$;
revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean) from public, anon, authenticated;
grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean) to service_role;

-- Bounded round-robin document sampling for survey queries (no keywords).
create or replace function public.survey_course_pages(
  course_id text,
  doc_ids text[] default null,
  allowed_purposes text[] default array['teaching','reference','formula'],
  per_doc_limit int default 3,
  total_limit int default 48,
  extra_pages jsonb default '[]'::jsonb
)
returns table(
  document_id text,
  page int,
  purpose text,
  body text,
  score float8
)
language sql
stable
set search_path = public
as $$
  with sampled as (
    select
      p.document_id,
      p.page,
      p.purpose,
      p.body,
      0::float8 as score,
      row_number() over (
        partition by p.document_id
        order by (p.purpose = 'teaching') desc, p.page asc
      ) as rn
    from public.pages p
    where p.course = course_id
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
  ),
  bounded as (
    select s.document_id, s.page, s.purpose, s.body, s.score
    from sampled s
    where s.rn <= greatest(1, least(coalesce(per_doc_limit, 3), 10))
    order by s.rn asc, s.document_id asc, s.page asc
    limit greatest(1, least(coalesce(total_limit, 48), 120))
  ),
  explicit as (
    select p.document_id, p.page, p.purpose, p.body, 0::float8 as score
    from jsonb_array_elements(coalesce(extra_pages, '[]'::jsonb)) as k
    join public.pages p
      on p.course = course_id
     and p.document_id = k->>'documentId'
     and p.page = (k->>'page')::int
    where k->>'documentId' is not null
      and (k->>'page') ~ '^[1-9][0-9]*$'
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
  )
  select distinct on (u.document_id, u.page)
    u.document_id, u.page, u.purpose, u.body, u.score
  from (
    select * from explicit
    union all
    select * from bounded
  ) u
  order by u.document_id, u.page;
$$;
revoke all on function public.survey_course_pages(text, text[], text[], int, int, jsonb) from public, anon, authenticated;
grant execute on function public.survey_course_pages(text, text[], text[], int, int, jsonb) to service_role;

-- Multi-course workspace hybrid search returning bounded top candidate pages
-- (with purpose, body, and RRF score) directly from PostgreSQL using the
-- existing chunks.embedding HNSW index and pages.search dual-FTS GIN index.
-- Body text is joined and filtered post-LIMIT to avoid TOAST detoasting on
-- non-top rows.
create or replace function public.workspace_hybrid_search(
  course_ids text[],
  keywords text,
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 40,
  allowed_purposes text[] default array['teaching','reference','formula']
)
returns table(
  course text,
  document_id text,
  page int,
  purpose text,
  body text,
  score float8
)
language sql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
  with semantic as (
    select c.course, c.document_id, c.page, c.embedding <=> query_vector as distance
    from public.chunks c
    join public.pages p
      on p.course = c.course
     and p.document_id = c.document_id
     and p.page = c.page
    where c.course = any(course_ids)
      and query_vector is not null
      and c.embedding is not null
      and (doc_ids is null or c.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
    order by c.embedding <=> query_vector
    limit 150
  ),
  lex as (
    select p.course, p.document_id, p.page, ts_rank_cd(p.search, tq.q) as weight
    from public.pages p,
      lateral (
        select public.fts_websearch_query('english'::regconfig, keywords)
          || public.fts_websearch_query('simple'::regconfig, keywords) as q
      ) tq
    where btrim(coalesce(keywords, '')) <> ''
      and p.course = any(course_ids)
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.search @@ tq.q
    order by weight desc
    limit 150
  ),
  ranks as (
    select s.course, s.document_id, s.page, row_number() over (order by min(distance)) as pos
    from semantic s
    group by 1, 2, 3
    union all
    select l.course, l.document_id, l.page, row_number() over (order by weight desc) as pos
    from lex l
  ),
  top as (
    select r.course, r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2, 3
    order by 4 desc
    limit greatest(1, least(coalesce(limit_count, 40), 100))
  )
  select t.course, t.document_id, t.page, p.purpose, p.body, t.score
  from top t
  join public.pages p
    on p.course = t.course
   and p.document_id = t.document_id
   and p.page = t.page
  where p.purpose <> 'noncontent'
    and btrim(p.body) <> ''
  order by t.score desc, t.course asc, t.document_id asc, t.page asc;
$$;
revoke all on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[]) from public, anon, authenticated;
grant execute on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[]) to service_role;
