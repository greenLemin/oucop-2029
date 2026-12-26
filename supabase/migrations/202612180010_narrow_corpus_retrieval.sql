set search_path = public, extensions;

-- Whether a page belongs to the persisted course final scope. Missing/null
-- final_scope means the course has no final-scope restriction. A document may
-- be fully allowed (jsonb true) or allow only a page-number array.
create or replace function public.corpus_final_scope_allows(
  scope jsonb,
  doc_id text,
  page_number int
)
returns boolean
language sql
immutable
set search_path = pg_catalog
as $$
  select scope is null
    or scope->'teaching'->doc_id = 'true'::jsonb
    or (
      jsonb_typeof(scope->'teaching'->doc_id) = 'array'
      and (scope->'teaching'->doc_id) @> to_jsonb(page_number)
    );
$$;
revoke all on function public.corpus_final_scope_allows(jsonb, text, int) from public, anon, authenticated;
grant execute on function public.corpus_final_scope_allows(jsonb, text, int) to service_role;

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

-- Bounded candidate-page search built on dual FTS (GIN) + semantic HNSW RRF,
-- filtered by final-scope pages, document IDs, and allowed purposes BEFORE the
-- per-channel 150-row limits so excluded pages cannot starve allowed matches.
-- Explicit verified/anchor pages, requested page numbers, and optional bounded
-- scoped-document fallbacks are unioned after ranked candidates.
drop function if exists public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean);
create or replace function public.search_course_pages(
  course_id text,
  keywords text default '',
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 60,
  allowed_purposes text[] default array['teaching','reference','formula'],
  extra_pages jsonb default '[]'::jsonb,
  requested_page int default null,
  include_scoped_fallback boolean default false,
  respect_final_scope boolean default true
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
  course_scope as (
    select c.final_scope
    from public.courses c
    where c.id = course_id
  ),
  semantic as (
    select c.document_id, c.page, c.embedding <=> query_vector as distance
    from public.chunks c
    join public.pages p
      on p.course = c.course
     and p.document_id = c.document_id
     and p.page = c.page
    cross join course_scope cs
    where c.course = course_id
      and query_vector is not null
      and c.embedding is not null
      and (doc_ids is null or c.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
    order by c.embedding <=> query_vector
    limit 150
  ),
  lex as (
    select p.document_id, p.page, ts_rank_cd(p.search, tq.q) as weight
    from public.pages p
    cross join course_scope cs
    cross join lateral (
      select public.fts_websearch_query('english'::regconfig, keywords)
        || public.fts_websearch_query('simple'::regconfig, keywords) as q
    ) tq
    where btrim(coalesce(keywords, '')) <> ''
      and p.course = course_id
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
      and p.search @@ tq.q
    order by weight desc
    limit 150
  ),
  ranks as (
    select s.document_id, s.page, row_number() over (order by min(distance)) as pos
    from semantic s
    group by 1, 2
    union all
    select l.document_id, l.page, row_number() over (order by weight desc) as pos
    from lex l
  ),
  ranked_top as (
    select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2
    order by 3 desc, 1 asc, 2 asc
    limit (select lim from params)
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
    cross join course_scope cs
    where requested_page is not null
      and requested_page > 0
      and doc_ids is not null
      and p.course = course_id
      and p.document_id = any(doc_ids)
      and p.page = requested_page
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
  ),
  scoped_ranked as (
    select
      p.document_id,
      p.page,
      0::float8 as score,
      row_number() over (partition by p.document_id order by p.page asc) as rn
    from public.pages p
    cross join course_scope cs
    where include_scoped_fallback
      and doc_ids is not null
      and p.course = course_id
      and p.document_id = any(doc_ids)
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
  ),
  scoped_fallback as (
    select s.document_id, s.page, s.score
    from scoped_ranked s, params
    where s.rn <= 12
    order by s.rn asc, s.document_id asc, s.page asc
    limit (select lim from params)
  ),
  combined as (
    select document_id, page, max(score)::float8 as score
    from (
      select document_id, page, score from ranked_top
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
  cross join course_scope cs
  where p.purpose <> 'noncontent'
    and btrim(p.body) <> ''
    and (
      not respect_final_scope
      or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
    )
  order by c.score desc, p.document_id asc, p.page asc;
$$;
revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) from public, anon, authenticated;
grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) to service_role;

-- Bounded round-robin document sampling for survey queries (no keywords).
drop function if exists public.survey_course_pages(text, text[], text[], int, int, jsonb);
create or replace function public.survey_course_pages(
  course_id text,
  doc_ids text[] default null,
  allowed_purposes text[] default array['teaching','reference','formula'],
  per_doc_limit int default 3,
  total_limit int default 48,
  extra_pages jsonb default '[]'::jsonb,
  respect_final_scope boolean default true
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
  with course_scope as (
    select c.final_scope
    from public.courses c
    where c.id = course_id
  ),
  sampled as (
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
    cross join course_scope cs
    where p.course = course_id
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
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
    cross join course_scope cs
    where k->>'documentId' is not null
      and (k->>'page') ~ '^[1-9][0-9]*$'
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
      and (
        not respect_final_scope
        or public.corpus_final_scope_allows(cs.final_scope, p.document_id, p.page)
      )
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
revoke all on function public.survey_course_pages(text, text[], text[], int, int, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.survey_course_pages(text, text[], text[], int, int, jsonb, boolean) to service_role;

-- Multi-course workspace hybrid search returning bounded top candidate pages
-- directly from PostgreSQL using the existing chunks.embedding HNSW index and
-- pages.search dual-FTS GIN index. Final-scope pages, excluded document kinds,
-- and allowed purposes are filtered inside the semantic/lexical channels BEFORE
-- their per-channel limits and the global ranking limit, so an excluded
-- course/document cannot starve allowed results. Requested-page matches are
-- deduped against ranked rows and appended after the ranked top limit so they
-- cannot be dropped by a full ranked result set.
drop function if exists public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[]);
create or replace function public.workspace_hybrid_search(
  course_ids text[],
  keywords text,
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 40,
  allowed_purposes text[] default array['teaching','reference','formula'],
  requested_page int default null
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
  with params as (
    select greatest(1, least(coalesce(limit_count, 40), 100)) as lim
  ),
  semantic as (
    select c.course, c.document_id, c.page, c.embedding <=> query_vector as distance
    from public.chunks c
    join public.pages p
      on p.course = c.course
     and p.document_id = c.document_id
     and p.page = c.page
    join public.courses co
      on co.id = c.course
    join public.documents d
      on d.course = p.course
     and d.id = p.document_id
    where c.course = any(course_ids)
      and query_vector is not null
      and c.embedding is not null
      and (doc_ids is null or c.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
      and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
    order by c.embedding <=> query_vector
    limit 150
  ),
  lex as (
    select p.course, p.document_id, p.page, ts_rank_cd(p.search, tq.q) as weight
    from public.pages p
    join public.courses co
      on co.id = p.course
    join public.documents d
      on d.course = p.course
     and d.id = p.document_id
    cross join lateral (
      select public.fts_websearch_query('english'::regconfig, keywords)
        || public.fts_websearch_query('simple'::regconfig, keywords) as q
    ) tq
    where btrim(coalesce(keywords, '')) <> ''
      and p.course = any(course_ids)
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.purpose <> 'noncontent'
      and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
      and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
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
  ranked as (
    select r.course, r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2, 3
  ),
  page_match as (
    select p.course, p.document_id, p.page, 0::float8 as score
    from public.pages p
    join public.courses co
      on co.id = p.course
    join public.documents d
      on d.course = p.course
     and d.id = p.document_id
    where requested_page is not null
      and requested_page > 0
      and p.course = any(course_ids)
      and (doc_ids is null or p.document_id = any(doc_ids))
      and (allowed_purposes is null or p.purpose = any(allowed_purposes))
      and p.page = requested_page
      and p.purpose <> 'noncontent'
      and btrim(p.body) <> ''
      and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
      and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
  ),
  ranked_top as (
    select r.course, r.document_id, r.page, r.score
    from ranked r
    order by r.score desc, r.course asc, r.document_id asc, r.page asc
    limit (select lim from params)
  ),
  combined as (
    select u.course, u.document_id, u.page, max(u.score)::float8 as score
    from (
      select course, document_id, page, score from ranked_top
      union all
      select course, document_id, page, score from page_match
    ) u
    group by 1, 2, 3
  )
  select t.course, t.document_id, t.page, p.purpose, p.body, t.score
  from combined t
  join public.pages p
    on p.course = t.course
   and p.document_id = t.document_id
   and p.page = t.page
  join public.courses co
    on co.id = t.course
  join public.documents d
    on d.course = p.course
   and d.id = p.document_id
  where p.purpose <> 'noncontent'
    and btrim(p.body) <> ''
    and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
    and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
  order by t.score desc, t.course asc, t.document_id asc, t.page asc;
$$;
revoke all on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) from public, anon, authenticated;
grant execute on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) to service_role;
