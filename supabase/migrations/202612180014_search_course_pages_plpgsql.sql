-- Transaction-safe migration: rewrite public.search_course_pages in dynamic
-- PL/pgSQL with validated %L course literals so PostgreSQL selects the
-- course-scoped partial HNSW indexes from 202612180011_course_scoped_indexes.sql
-- and reads chunks.purpose directly without joining public.pages in the semantic
-- CTE. Also drops the duplicate public.pages_search GIN index recreated by
-- 202612180012_nfkc_fts_normalization.sql while retaining
-- pages_course_purpose_search_gin, MAIN storage on public.pages.search, and the
-- global fallback public.chunks_embedding HNSW index.

set search_path = public, extensions;

-- 1. Keep MAIN storage and the composite GIN index on public.pages, then drop
-- the redundant plain pages_search GIN index recreated by migration 0012.
alter table public.pages
  alter column search set storage main;

create index if not exists pages_course_purpose_search_gin
  on public.pages using gin (course, purpose, search);

drop index if exists public.pages_search;

-- 2. Rewrite public.search_course_pages in dynamic PL/pgSQL preserving the
-- exact 10-parameter signature, return columns, hnsw.iterative_scan setting,
-- and service_role-only execute grant from 202612180010_narrow_corpus_retrieval.sql.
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
language plpgsql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
declare
  course_final_scope jsonb;
  enforce_final_scope boolean;
  has_vector boolean := query_vector is not null;
  has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  has_extra_pages boolean := extra_pages is not null and extra_pages <> '[]'::jsonb;
  has_page_match boolean := requested_page is not null and requested_page > 0 and doc_ids is not null;
  has_scoped_fallback boolean := coalesce(include_scoped_fallback, false) and doc_ids is not null;
  lex_query tsquery;
  clamped_limit int := greatest(1, least(coalesce(limit_count, 60), 100));
  sem_doc_filter text;
  sem_purpose_filter text;
  sem_scope_filter text;
  lex_doc_filter text;
  lex_purpose_filter text;
  lex_scope_filter text;
  final_scope_filter text;
  cte_parts text[] := array[]::text[];
  union_parts text[] := array[]::text[];
  sql_text text;
begin
  if course_id is null then
    raise exception 'Invalid course_id: <null>'
      using errcode = 'invalid_parameter_value';
  end if;

  select c.final_scope
  into course_final_scope
  from public.courses c
  where c.id = course_id;

  if not found then
    raise exception 'Invalid course_id: %', course_id
      using errcode = 'invalid_parameter_value';
  end if;

  enforce_final_scope := coalesce(respect_final_scope, true) and course_final_scope is not null;

  if has_keywords then
    lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if lex_query is null or lex_query = ''::tsquery then
      has_keywords := false;
    end if;
  end if;

  if not has_vector
     and not has_keywords
     and not has_extra_pages
     and not has_page_match
     and not has_scoped_fallback then
    return;
  end if;

  sem_doc_filter := case when doc_ids is not null then ' and c.document_id = any($3)' else '' end;
  sem_purpose_filter := case when allowed_purposes is not null then ' and c.purpose = any($4)' else '' end;
  sem_scope_filter := case when enforce_final_scope then ' and public.corpus_final_scope_allows($5, c.document_id, c.page)' else '' end;

  lex_doc_filter := case when doc_ids is not null then ' and p.document_id = any($3)' else '' end;
  lex_purpose_filter := case when allowed_purposes is not null then ' and p.purpose = any($4)' else '' end;
  lex_scope_filter := case when enforce_final_scope then ' and public.corpus_final_scope_allows($5, p.document_id, p.page)' else '' end;
  final_scope_filter := lex_scope_filter;

  if has_vector then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$
        semantic as (
          select c.document_id, c.page, c.embedding <=> $1 as distance
          from public.chunks c
          where c.course = %L
            and c.embedding is not null
            and c.purpose <> 'noncontent'%s%s%s
          order by c.embedding <=> $1
          limit 150
        )
        $q$,
        course_id,
        sem_doc_filter,
        sem_purpose_filter,
        sem_scope_filter
      )
    );
  end if;

  if has_keywords then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$
        lex_candidates as (
          select p.document_id, p.page, p.search
          from public.pages p
          where p.course = %L%s
            and p.purpose <> 'noncontent'%s%s
            and p.search @@ $2
        ),
        lex as (
          select lc.document_id, lc.page, ts_rank_cd(lc.search, $2) as weight
          from lex_candidates lc
          order by weight desc
          limit 150
        )
        $q$,
        course_id,
        lex_purpose_filter,
        lex_doc_filter,
        lex_scope_filter
      )
    );
  end if;

  if has_vector and has_keywords then
    cte_parts := array_append(
      cte_parts,
      $q$
      ranks as (
        select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2
        union all
        select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l
      ),
      ranked_top as (
        select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
        from ranks r
        group by 1, 2
        order by 3 desc, 1 asc, 2 asc
        limit $6
      )
      $q$
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from ranked_top');
  elsif has_vector then
    cte_parts := array_append(
      cte_parts,
      $q$
      ranks as (
        select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2
      ),
      ranked_top as (
        select r.document_id, r.page, (1.0 / (60 + r.pos))::float8 as score
        from ranks r
        order by 3 desc, 1 asc, 2 asc
        limit $6
      )
      $q$
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from ranked_top');
  elsif has_keywords then
    cte_parts := array_append(
      cte_parts,
      $q$
      ranks as (
        select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l
      ),
      ranked_top as (
        select r.document_id, r.page, (1.0 / (60 + r.pos))::float8 as score
        from ranks r
        order by 3 desc, 1 asc, 2 asc
        limit $6
      )
      $q$
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from ranked_top');
  end if;

  if has_extra_pages then
    cte_parts := array_append(
      cte_parts,
      $q$
      explicit as (
        select distinct
          k->>'documentId' as document_id,
          (k->>'page')::int as page,
          0::float8 as score
        from jsonb_array_elements(coalesce($7, '[]'::jsonb)) as k
        where k->>'documentId' is not null
          and (k->>'page') ~ '^[1-9][0-9]*$'
      )
      $q$
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from explicit');
  end if;

  if has_page_match then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$
        page_match as (
          select p.document_id, p.page, 0::float8 as score
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)
            and p.page = $8%s
            and p.purpose <> 'noncontent'
            and btrim(p.body) <> ''%s
        )
        $q$,
        course_id,
        lex_purpose_filter,
        lex_scope_filter
      )
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from page_match');
  end if;

  if has_scoped_fallback then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$
        scoped_ranked as (
          select
            p.document_id,
            p.page,
            0::float8 as score,
            row_number() over (partition by p.document_id order by p.page asc) as rn
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)%s
            and p.purpose <> 'noncontent'
            and btrim(p.body) <> ''%s
        ),
        scoped_fallback as (
          select s.document_id, s.page, s.score
          from scoped_ranked s
          where s.rn <= 12
          order by s.rn asc, s.document_id asc, s.page asc
          limit $6
        )
        $q$,
        course_id,
        lex_purpose_filter,
        lex_scope_filter
      )
    );
    union_parts := array_append(union_parts, 'select document_id, page, score from scoped_fallback');
  end if;

  cte_parts := array_append(
    cte_parts,
    format(
      $q$
      combined as (
        select u.document_id, u.page, max(u.score)::float8 as score
        from (%s) u
        group by u.document_id, u.page
      )
      $q$,
      array_to_string(union_parts, ' union all ')
    )
  );

  sql_text := format(
    $q$
    with %s
    select p.document_id, p.page, p.purpose, p.body, c.score
    from combined c
    join public.pages p
      on p.course = %L
     and p.document_id = c.document_id
     and p.page = c.page
    where p.purpose <> 'noncontent'
      and btrim(p.body) <> ''%s
    order by c.score desc, p.document_id asc, p.page asc
    $q$,
    array_to_string(cte_parts, ', '),
    course_id,
    final_scope_filter
  );

  return query execute sql_text
    using
      query_vector,
      lex_query,
      doc_ids,
      allowed_purposes,
      course_final_scope,
      clamped_limit,
      extra_pages,
      requested_page;
end $$;

revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) from public, anon, authenticated;
grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) to service_role;
