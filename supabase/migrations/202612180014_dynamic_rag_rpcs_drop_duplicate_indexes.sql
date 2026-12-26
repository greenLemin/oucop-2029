-- Transaction-safe migration (no explicit BEGIN/COMMIT, no CONCURRENTLY):
-- 1. Rewrite public.search_course_pages and public.workspace_hybrid_search in
--    dynamic plpgsql with allowlisted %L-formatted course literals so Postgres
--    routes semantic scans through the six course-scoped partial HNSW indexes
--    (chunks_embedding_<course>) and lexical scans through
--    pages_course_purpose_search_gin, without joining public.pages inside
--    semantic CTEs.
-- 2. Drop redundant indexes (public.pages_search and global
--    public.chunks_embedding) and unused public.hybrid_search overloads.
--
-- Course onboarding note:
-- Because the global public.chunks_embedding HNSW index is dropped in this
-- migration, any future course added to public.courses MUST include a matching
-- partial HNSW index on public.chunks:
--   create index if not exists chunks_embedding_<course_slug>
--     on public.chunks using hnsw (embedding halfvec_cosine_ops)
--     where course = '<course_id>' and embedding is not null;

set search_path = public, extensions;

-- 1. Rewrite public.search_course_pages in dynamic plpgsql while preserving
--    its exact 10-argument signature, return columns, RRF formula,
--    extra_pages, requested_page, include_scoped_fallback, respect_final_scope,
--    and service_role-only permissions.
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
  v_final_scope jsonb;
  v_apply_scope boolean;
  v_has_vector boolean := query_vector is not null;
  v_has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  v_lex_query tsquery;
  v_clamped_limit int := greatest(1, least(coalesce(limit_count, 60), 100));
  v_has_extra boolean :=
    jsonb_typeof(coalesce(extra_pages, '[]'::jsonb)) = 'array'
    and jsonb_array_length(coalesce(extra_pages, '[]'::jsonb)) > 0;
  v_has_page_match boolean :=
    requested_page is not null
    and requested_page > 0
    and doc_ids is not null;
  v_has_scoped_fallback boolean :=
    coalesce(include_scoped_fallback, false)
    and doc_ids is not null;
  v_sem_doc_filter text := '';
  v_sem_purpose_filter text := '';
  v_sem_scope_filter text := '';
  v_lex_doc_filter text := '';
  v_lex_purpose_filter text := '';
  v_lex_scope_filter text := '';
  v_ctes text[] := array[]::text[];
  v_rank_branches text[] := array[]::text[];
  v_combined_branches text[] := array[]::text[];
  v_sql text;
begin
  -- Validate course_id against public.courses and load final_scope once.
  -- Invalid or injected course_id inputs return an empty set without executing
  -- dynamic SQL.
  if course_id is null then
    return;
  end if;

  select c.final_scope
    into v_final_scope
  from public.courses c
  where c.id = course_id;

  if not found then
    return;
  end if;

  v_apply_scope := coalesce(respect_final_scope, true) and v_final_scope is not null;

  if v_has_keywords then
    v_lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if v_lex_query is null or v_lex_query = ''::tsquery then
      v_has_keywords := false;
    end if;
  end if;

  if not v_has_vector
     and not v_has_keywords
     and not v_has_extra
     and not v_has_page_match
     and not v_has_scoped_fallback then
    return;
  end if;

  if doc_ids is not null then
    v_sem_doc_filter := ' and c.document_id = any($3)';
    v_lex_doc_filter := ' and p.document_id = any($3)';
  end if;

  if allowed_purposes is not null then
    v_sem_purpose_filter := ' and c.purpose = any($4)';
    v_lex_purpose_filter := ' and p.purpose = any($4)';
  end if;

  if v_apply_scope then
    v_sem_scope_filter := ' and public.corpus_final_scope_allows($8, c.document_id, c.page)';
    v_lex_scope_filter := ' and public.corpus_final_scope_allows($8, p.document_id, p.page)';
  end if;

  if v_has_vector then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$semantic as (
          select c.document_id, c.page, c.embedding <=> $1 as distance
          from public.chunks c
          where c.course = %L
            and c.embedding is not null
            and c.purpose <> 'noncontent'%s%s%s
          order by c.embedding <=> $1
          limit 150
        )$q$,
        course_id,
        v_sem_doc_filter,
        v_sem_purpose_filter,
        v_sem_scope_filter
      )
    );
    v_rank_branches := array_append(
      v_rank_branches,
      $q$select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2$q$
    );
  end if;

  if v_has_keywords then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$lex_candidates as (
          select p.document_id, p.page, p.search
          from public.pages p
          where p.course = %L%s%s
            and p.purpose <> 'noncontent'%s
            and p.search @@ $2
        ),
        lex as (
          select lc.document_id, lc.page, ts_rank_cd(lc.search, $2) as weight
          from lex_candidates lc
          order by weight desc
          limit 150
        )$q$,
        course_id,
        v_lex_purpose_filter,
        v_lex_doc_filter,
        v_lex_scope_filter
      )
    );
    v_rank_branches := array_append(
      v_rank_branches,
      $q$select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l$q$
    );
  end if;

  if cardinality(v_rank_branches) > 0 then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$ranks as (
          %s
        ),
        ranked_top as (
          select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
          from ranks r
          group by 1, 2
          order by 3 desc, 1 asc, 2 asc
          limit $5
        )$q$,
        array_to_string(v_rank_branches, E'\n          union all\n          ')
      )
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select document_id, page, score from ranked_top'
    );
  end if;

  if v_has_extra then
    v_ctes := array_append(
      v_ctes,
      $q$explicit as (
        select distinct
          k->>'documentId' as document_id,
          (k->>'page')::int as page,
          0::float8 as score
        from jsonb_array_elements(coalesce($6, '[]'::jsonb)) as k
        where k->>'documentId' is not null
          and (k->>'page') ~ '^[1-9][0-9]*$'
      )$q$
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select document_id, page, score from explicit'
    );
  end if;

  if v_has_page_match then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$page_match as (
          select p.document_id, p.page, 0::float8 as score
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)
            and p.page = $7%s
            and p.purpose <> 'noncontent'
            and btrim(p.body) <> ''%s
        )$q$,
        course_id,
        v_lex_purpose_filter,
        v_lex_scope_filter
      )
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select document_id, page, score from page_match'
    );
  end if;

  if v_has_scoped_fallback then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$scoped_ranked as (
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
          limit $5
        )$q$,
        course_id,
        v_lex_purpose_filter,
        v_lex_scope_filter
      )
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select document_id, page, score from scoped_fallback'
    );
  end if;

  v_ctes := array_append(
    v_ctes,
    format(
      $q$combined as (
        select document_id, page, max(score)::float8 as score
        from (
          %s
        ) u
        group by document_id, page
      )$q$,
      array_to_string(v_combined_branches, E'\n          union all\n          ')
    )
  );

  v_sql := format(
    $q$with %s
    select p.document_id, p.page, p.purpose, p.body, c.score
    from combined c
    join public.pages p
      on p.course = %L
     and p.document_id = c.document_id
     and p.page = c.page
    where p.purpose <> 'noncontent'
      and btrim(p.body) <> ''%s
    order by c.score desc, p.document_id asc, p.page asc$q$,
    array_to_string(v_ctes, E',\n    '),
    course_id,
    v_lex_scope_filter
  );

  return query execute v_sql
    using query_vector, v_lex_query, doc_ids, allowed_purposes, v_clamped_limit, extra_pages, requested_page, v_final_scope;
end $$;

revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) from public, anon, authenticated;
grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) to service_role;

-- 2. Rewrite public.workspace_hybrid_search in dynamic plpgsql while preserving
--    its exact 7-argument signature, return columns, requested_page
--    deduplication, and service_role-only permissions.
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
language plpgsql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
declare
  v_valid_courses text[] := array[]::text[];
  v_course_rec record;
  v_has_vector boolean := query_vector is not null;
  v_has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  v_lex_query tsquery;
  v_clamped_limit int := greatest(1, least(coalesce(limit_count, 40), 100));
  v_has_page_match boolean := requested_page is not null and requested_page > 0;
  v_sem_doc_filter text := '';
  v_sem_purpose_filter text := '';
  v_lex_doc_filter text := '';
  v_lex_purpose_filter text := '';
  v_sem_branches text[] := array[]::text[];
  v_allowed_doc_count int;
  v_excluded_doc_ids text[];
  v_excluded_doc_filter text;
  v_scope_filter text;
  v_ctes text[] := array[]::text[];
  v_rank_branches text[] := array[]::text[];
  v_combined_branches text[] := array[]::text[];
  v_sql text;
begin
  if course_ids is null or cardinality(course_ids) = 0 then
    return;
  end if;

  if v_has_keywords then
    v_lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if v_lex_query is null or v_lex_query = ''::tsquery then
      v_has_keywords := false;
    end if;
  end if;

  if not v_has_vector and not v_has_keywords and not v_has_page_match then
    return;
  end if;

  if doc_ids is not null then
    v_sem_doc_filter := ' and c.document_id = any($3)';
    v_lex_doc_filter := ' and p.document_id = any($3)';
  end if;

  if allowed_purposes is not null then
    v_sem_purpose_filter := ' and c.purpose = any($4)';
    v_lex_purpose_filter := ' and p.purpose = any($4)';
  end if;

  -- Allowlist every course_id against public.courses and check document
  -- metadata via public.documents once per course before formatting %L
  -- literals for per-course partial HNSW branches.
  for v_course_rec in
    select c.id, c.final_scope
    from public.courses c
    where c.id = any(course_ids)
    order by c.id
  loop
    v_valid_courses := array_append(v_valid_courses, v_course_rec.id);

    if v_has_vector then
      select
        count(*) filter (
          where coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
        )::int,
        array_agg(d.id) filter (
          where coalesce(d.metadata->>'kind', '') in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
        )
        into v_allowed_doc_count, v_excluded_doc_ids
      from public.documents d
      where d.course = v_course_rec.id
        and (doc_ids is null or d.id = any(doc_ids));

      if coalesce(v_allowed_doc_count, 0) = 0 then
        continue;
      end if;

      if v_excluded_doc_ids is not null and cardinality(v_excluded_doc_ids) > 0 then
        v_excluded_doc_filter := format(
          ' and not (c.document_id = any(%L::text[]))',
          v_excluded_doc_ids::text
        );
      else
        v_excluded_doc_filter := '';
      end if;

      if v_course_rec.final_scope is not null then
        v_scope_filter := format(
          ' and public.corpus_final_scope_allows(%L::jsonb, c.document_id, c.page)',
          v_course_rec.final_scope::text
        );
      else
        v_scope_filter := '';
      end if;

      v_sem_branches := array_append(
        v_sem_branches,
        format(
          $q$(
            select c.course, c.document_id, c.page, c.embedding <=> $1 as distance
            from public.chunks c
            where c.course = %L
              and c.embedding is not null
              and c.purpose <> 'noncontent'%s%s%s%s
            order by c.embedding <=> $1
            limit 150
          )$q$,
          v_course_rec.id,
          v_sem_doc_filter,
          v_sem_purpose_filter,
          v_excluded_doc_filter,
          v_scope_filter
        )
      );
    end if;
  end loop;

  if cardinality(v_valid_courses) = 0 then
    return;
  end if;

  if v_has_vector and cardinality(v_sem_branches) > 0 then
    if cardinality(v_sem_branches) = 1 then
      v_ctes := array_append(
        v_ctes,
        format('semantic as %s', v_sem_branches[1])
      );
    else
      v_ctes := array_append(
        v_ctes,
        format(
          $q$semantic as (
            select s.course, s.document_id, s.page, s.distance
            from (
              %s
            ) s
            order by s.distance
            limit 150
          )$q$,
          array_to_string(v_sem_branches, E'\n              union all\n              ')
        )
      );
    end if;
    v_rank_branches := array_append(
      v_rank_branches,
      $q$select s.course, s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2, 3$q$
    );
  end if;

  if v_has_keywords then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$lex_candidates as (
          select p.course, p.document_id, p.page, p.search
          from public.pages p
          join public.courses co
            on co.id = p.course
          join public.documents d
            on d.course = p.course
           and d.id = p.document_id
          where p.course = any($6)%s%s
            and p.purpose <> 'noncontent'
            and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
            and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
            and p.search @@ $2
        ),
        lex as (
          select lc.course, lc.document_id, lc.page, ts_rank_cd(lc.search, $2) as weight
          from lex_candidates lc
          order by weight desc
          limit 150
        )$q$,
        v_lex_purpose_filter,
        v_lex_doc_filter
      )
    );
    v_rank_branches := array_append(
      v_rank_branches,
      $q$select l.course, l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l$q$
    );
  end if;

  if cardinality(v_rank_branches) > 0 then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$ranks as (
          %s
        ),
        ranked_top as (
          select r.course, r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
          from ranks r
          group by 1, 2, 3
          order by 4 desc, 1 asc, 2 asc, 3 asc
          limit $5
        )$q$,
        array_to_string(v_rank_branches, E'\n          union all\n          ')
      )
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select course, document_id, page, score from ranked_top'
    );
  end if;

  if v_has_page_match then
    v_ctes := array_append(
      v_ctes,
      format(
        $q$page_match as (
          select p.course, p.document_id, p.page, 0::float8 as score
          from public.pages p
          join public.courses co
            on co.id = p.course
          join public.documents d
            on d.course = p.course
           and d.id = p.document_id
          where p.course = any($6)%s%s
            and p.page = $7
            and p.purpose <> 'noncontent'
            and btrim(p.body) <> ''
            and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
            and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
        )$q$,
        v_lex_doc_filter,
        v_lex_purpose_filter
      )
    );
    v_combined_branches := array_append(
      v_combined_branches,
      'select course, document_id, page, score from page_match'
    );
  end if;

  if cardinality(v_combined_branches) = 0 then
    return;
  end if;

  v_ctes := array_append(
    v_ctes,
    format(
      $q$combined as (
        select u.course, u.document_id, u.page, max(u.score)::float8 as score
        from (
          %s
        ) u
        group by 1, 2, 3
      )$q$,
      array_to_string(v_combined_branches, E'\n          union all\n          ')
    )
  );

  v_sql := format(
    $q$with %s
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
    order by t.score desc, t.course asc, t.document_id asc, t.page asc$q$,
    array_to_string(v_ctes, E',\n    ')
  );

  return query execute v_sql
    using query_vector, v_lex_query, doc_ids, allowed_purposes, v_clamped_limit, v_valid_courses, requested_page;
end $$;

revoke all on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) from public, anon, authenticated;
grant execute on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) to service_role;

-- 3. Drop redundant indexes (~19 MB reclaimed on Supabase Nano) and unused
--    public.hybrid_search overloads (zero runtime callers in lib/ or app/).
drop index if exists public.pages_search;
drop index if exists public.chunks_embedding;
drop function if exists public.hybrid_search(text, text, halfvec, text[], int);
drop function if exists public.hybrid_search(text, text, halfvec, text[], int, text[]);
