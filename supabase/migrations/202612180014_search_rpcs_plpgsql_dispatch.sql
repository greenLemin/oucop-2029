-- Transaction-safe migration: rewrite active search RPCs (search_course_pages
-- and workspace_hybrid_search) as dynamic PL/pgSQL functions with validated %L
-- course dispatch, direct chunks.purpose filtering (removing per-candidate
-- public.pages joins inside semantic CTEs), blank/empty tsquery short-circuiting,
-- and drop the redundant public.pages_search GIN index recreated in 0012 while
-- preserving pages_course_purpose_search_gin, MAIN storage on pages.search, and
-- the global chunks_embedding fallback HNSW index.

set search_path = public, extensions;

-- 1. Keep MAIN storage and the composite GIN index on public.pages, then drop
-- the redundant single-column pages_search GIN index recreated in
-- 202612180012_nfkc_fts_normalization.sql.
alter table public.pages
  alter column search set storage main;

create index if not exists pages_course_purpose_search_gin
  on public.pages using gin (course, purpose, search);

drop index if exists public.pages_search;

-- 2. Rewrite public.search_course_pages in PL/pgSQL to validate course_id
-- against public.courses, dispatch %L-quoted course literals so PostgreSQL
-- selects chunks_embedding_<course> and pages_course_purpose_search_gin,
-- filter chunks.purpose directly without joining public.pages in the semantic
-- CTE, and skip lexical query evaluation when keywords are blank or empty.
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
  has_vector boolean := query_vector is not null;
  has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  lex_query tsquery;
  clamped_limit int := greatest(1, least(coalesce(limit_count, 60), 100));
  has_extra_pages boolean := extra_pages is not null
    and jsonb_typeof(extra_pages) = 'array'
    and jsonb_array_length(extra_pages) > 0;
  has_requested_page boolean := requested_page is not null
    and requested_page > 0
    and doc_ids is not null;
  has_scoped_fallback boolean := coalesce(include_scoped_fallback, false)
    and doc_ids is not null;
  apply_final_scope boolean;
  total_course_docs int := 0;
  excluded_scope_docs text[];
  partial_scope_docs text[];
  excluded_docs_lit text;
  partial_docs_lit text;
  cte_parts text[] := array[]::text[];
  rank_parts text[] := array[]::text[];
  union_parts text[] := array[]::text[];
  sem_doc_filter text;
  sem_purpose_filter text;
  sem_scope_filter text := '';
  lex_doc_filter text;
  lex_purpose_filter text;
  lex_scope_filter text;
  final_scope_filter text;
  sql_text text;
begin
  if course_id is null then
    raise exception 'Invalid course_id: <null>'
      using errcode = 'invalid_parameter_value';
  end if;

  select c.final_scope
    into v_final_scope
  from public.courses c
  where c.id = course_id;

  if not found then
    raise exception 'Invalid course_id: %', course_id
      using errcode = 'invalid_parameter_value';
  end if;

  if has_keywords then
    lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if lex_query is null or lex_query = ''::tsquery then
      has_keywords := false;
    end if;
  end if;

  apply_final_scope := coalesce(respect_final_scope, true) and v_final_scope is not null;

  -- Pre-resolve document-level final_scope exclusions from public.documents so
  -- the semantic CTE avoids per-candidate black-box function estimates that can
  -- deter PostgreSQL from choosing the partial HNSW index.
  if has_vector and apply_final_scope then
    select
      count(*)::int,
      array_agg(d.id order by d.id) filter (
        where not coalesce(
          v_final_scope->'teaching'->d.id = 'true'::jsonb
          or (
            jsonb_typeof(v_final_scope->'teaching'->d.id) = 'array'
            and jsonb_array_length(v_final_scope->'teaching'->d.id) > 0
          ),
          false
        )
      ),
      array_agg(d.id order by d.id) filter (
        where jsonb_typeof(v_final_scope->'teaching'->d.id) = 'array'
          and jsonb_array_length(v_final_scope->'teaching'->d.id) > 0
      )
      into total_course_docs, excluded_scope_docs, partial_scope_docs
    from public.documents d
    where d.course = course_id;

    if total_course_docs = 0
       or coalesce(cardinality(excluded_scope_docs), 0) = total_course_docs then
      has_vector := false;
    else
      if coalesce(cardinality(excluded_scope_docs), 0) > 0 then
        select string_agg(format('%L', doc_id), ', ')
          into excluded_docs_lit
        from unnest(excluded_scope_docs) as doc_id;
        sem_scope_filter := sem_scope_filter
          || ' and c.document_id <> all(array[' || excluded_docs_lit || ']::text[])';
      end if;
      if coalesce(cardinality(partial_scope_docs), 0) > 0 then
        select string_agg(format('%L', doc_id), ', ')
          into partial_docs_lit
        from unnest(partial_scope_docs) as doc_id;
        sem_scope_filter := sem_scope_filter
          || ' and (c.document_id <> all(array[' || partial_docs_lit
          || ']::text[]) or public.corpus_final_scope_allows($8, c.document_id, c.page))';
      end if;
    end if;
  end if;

  if not has_vector
     and not has_keywords
     and not has_extra_pages
     and not has_requested_page
     and not has_scoped_fallback then
    return;
  end if;

  -- Parameter slots passed to EXECUTE ... USING:
  --   $1: query_vector      (halfvec(512))
  --   $2: lex_query         (tsquery)
  --   $3: doc_ids           (text[])
  --   $4: allowed_purposes  (text[])
  --   $5: clamped_limit     (int)
  --   $6: extra_pages       (jsonb)
  --   $7: requested_page    (int)
  --   $8: v_final_scope     (jsonb)
  sem_doc_filter := case when doc_ids is not null then ' and c.document_id = any($3)' else '' end;
  sem_purpose_filter := case when allowed_purposes is not null then ' and c.purpose = any($4)' else '' end;

  lex_doc_filter := case when doc_ids is not null then ' and p.document_id = any($3)' else '' end;
  lex_purpose_filter := case when allowed_purposes is not null then ' and p.purpose = any($4)' else '' end;
  lex_scope_filter := case when apply_final_scope then ' and public.corpus_final_scope_allows($8, p.document_id, p.page)' else '' end;
  final_scope_filter := case when apply_final_scope then ' and public.corpus_final_scope_allows($8, p.document_id, p.page)' else '' end;

  if has_vector then
    cte_parts := array_append(
      cte_parts,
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
        sem_doc_filter,
        sem_purpose_filter,
        sem_scope_filter
      )
    );
    rank_parts := array_append(
      rank_parts,
      $q$select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2$q$
    );
  end if;

  if has_keywords then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$lex_candidates as (
          select p.document_id, p.page, p.search
          from public.pages p
          where p.course = %L
            and p.purpose <> 'noncontent'%s%s%s
            and p.search @@ $2
        ),
        lex as (
          select lc.document_id, lc.page, ts_rank_cd(lc.search, $2) as weight
          from lex_candidates lc
          order by weight desc
          limit 150
        )$q$,
        course_id,
        lex_purpose_filter,
        lex_doc_filter,
        lex_scope_filter
      )
    );
    rank_parts := array_append(
      rank_parts,
      $q$select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l$q$
    );
  end if;

  if has_vector or has_keywords then
    cte_parts := array_append(
      cte_parts,
      'ranks as (' || array_to_string(rank_parts, ' union all ') || ')'
    );
    cte_parts := array_append(
      cte_parts,
      $q$ranked_top as (
        select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
        from ranks r
        group by 1, 2
        order by 3 desc, 1 asc, 2 asc
        limit $5
      )$q$
    );
    union_parts := array_append(
      union_parts,
      'select document_id, page, score from ranked_top'
    );
  end if;

  if has_extra_pages then
    cte_parts := array_append(
      cte_parts,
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
    union_parts := array_append(
      union_parts,
      'select document_id, page, score from explicit'
    );
  end if;

  if has_requested_page then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$page_match as (
          select p.document_id, p.page, 0::float8 as score
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)
            and p.page = $7
            and p.purpose <> 'noncontent'%s
            and btrim(p.body) <> ''%s
        )$q$,
        course_id,
        lex_purpose_filter,
        lex_scope_filter
      )
    );
    union_parts := array_append(
      union_parts,
      'select document_id, page, score from page_match'
    );
  end if;

  if has_scoped_fallback then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$scoped_ranked as (
          select
            p.document_id,
            p.page,
            0::float8 as score,
            row_number() over (partition by p.document_id order by p.page asc) as rn
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)
            and p.purpose <> 'noncontent'%s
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
        lex_purpose_filter,
        lex_scope_filter
      )
    );
    union_parts := array_append(
      union_parts,
      'select document_id, page, score from scoped_fallback'
    );
  end if;

  cte_parts := array_append(
    cte_parts,
    'combined as (select document_id, page, max(score)::float8 as score from ('
      || array_to_string(union_parts, ' union all ')
      || ') u group by document_id, page)'
  );

  sql_text := 'with '
    || array_to_string(cte_parts, ', ')
    || format(
      $q$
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
      course_id,
      final_scope_filter
    );

  return query execute sql_text
    using query_vector, lex_query, doc_ids, allowed_purposes, clamped_limit, extra_pages, requested_page, v_final_scope;
end $$;

revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) from public, anon, authenticated;
grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) to service_role;

-- 3. Rewrite public.workspace_hybrid_search in PL/pgSQL to validate every
-- element of course_ids against public.courses, execute per-course %L-quoted
-- semantic branches combined with UNION ALL before global RRF ranking, filter
-- chunks.purpose directly without joining public.pages in the semantic CTE,
-- and skip lexical query evaluation when keywords are blank or empty.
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
  invalid_course text;
  valid_courses text[];
  cid text;
  v_final_scope jsonb;
  total_course_docs int;
  excluded_course_docs text[];
  partial_course_docs text[];
  excluded_docs_lit text;
  partial_docs_lit text;
  branch_extra_filter text;
  branch_join text;
  quoted_courses text;
  has_vector boolean := query_vector is not null;
  has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  lex_query tsquery;
  has_requested_page boolean := requested_page is not null and requested_page > 0;
  clamped_limit int := greatest(1, least(coalesce(limit_count, 40), 100));
  cte_parts text[] := array[]::text[];
  sem_branches text[] := array[]::text[];
  rank_parts text[] := array[]::text[];
  union_parts text[] := array[]::text[];
  sem_doc_filter text;
  sem_purpose_filter text;
  lex_doc_filter text;
  lex_purpose_filter text;
  sql_text text;
begin
  if course_ids is null or cardinality(course_ids) = 0 then
    return;
  end if;

  select raw_cid
    into invalid_course
  from unnest(course_ids) as raw_cid
  where raw_cid is null
     or not exists (select 1 from public.courses c where c.id = raw_cid)
  limit 1;

  if found then
    raise exception 'Invalid course_id in course_ids: %', coalesce(invalid_course, '<null>')
      using errcode = 'invalid_parameter_value';
  end if;

  select array_agg(distinct raw_cid order by raw_cid)
    into valid_courses
  from unnest(course_ids) as raw_cid;

  if has_keywords then
    lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if lex_query is null or lex_query = ''::tsquery then
      has_keywords := false;
    end if;
  end if;

  if not has_vector and not has_keywords and not has_requested_page then
    return;
  end if;

  select string_agg(format('%L', raw_cid), ', ' order by raw_cid)
    into quoted_courses
  from unnest(valid_courses) as raw_cid;

  -- Parameter slots passed to EXECUTE ... USING:
  --   $1: query_vector      (halfvec(512))
  --   $2: lex_query         (tsquery)
  --   $3: doc_ids           (text[])
  --   $4: allowed_purposes  (text[])
  --   $5: clamped_limit     (int)
  --   $6: requested_page    (int)
  sem_doc_filter := case when doc_ids is not null then ' and c.document_id = any($3)' else '' end;
  sem_purpose_filter := case when allowed_purposes is not null then ' and c.purpose = any($4)' else '' end;
  lex_doc_filter := case when doc_ids is not null then ' and p.document_id = any($3)' else '' end;
  lex_purpose_filter := case when allowed_purposes is not null then ' and p.purpose = any($4)' else '' end;

  if has_vector then
    foreach cid in array valid_courses loop
      select co.final_scope
        into v_final_scope
      from public.courses co
      where co.id = cid;

      -- Pre-resolve excluded document kinds and document-level final_scope
      -- exclusions per course so each semantic branch scans public.chunks
      -- directly via its partial HNSW index without joining public.pages or
      -- public.documents on every candidate.
      select
        count(*)::int,
        array_agg(d.id order by d.id) filter (
          where coalesce(d.metadata->>'kind', '') in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
             or (
               v_final_scope is not null
               and not coalesce(
                 v_final_scope->'teaching'->d.id = 'true'::jsonb
                 or (
                   jsonb_typeof(v_final_scope->'teaching'->d.id) = 'array'
                   and jsonb_array_length(v_final_scope->'teaching'->d.id) > 0
                 ),
                 false
               )
             )
        ),
        array_agg(d.id order by d.id) filter (
          where coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
            and v_final_scope is not null
            and jsonb_typeof(v_final_scope->'teaching'->d.id) = 'array'
            and jsonb_array_length(v_final_scope->'teaching'->d.id) > 0
        )
        into total_course_docs, excluded_course_docs, partial_course_docs
      from public.documents d
      where d.course = cid
        and (doc_ids is null or d.id = any(doc_ids));

      if total_course_docs = 0
         or coalesce(cardinality(excluded_course_docs), 0) = total_course_docs then
        continue;
      end if;

      branch_join := '';
      branch_extra_filter := '';

      if coalesce(cardinality(excluded_course_docs), 0) > 0 then
        select string_agg(format('%L', doc_id), ', ')
          into excluded_docs_lit
        from unnest(excluded_course_docs) as doc_id;
        branch_extra_filter := branch_extra_filter
          || ' and c.document_id <> all(array[' || excluded_docs_lit || ']::text[])';
      end if;

      if coalesce(cardinality(partial_course_docs), 0) > 0 then
        select string_agg(format('%L', doc_id), ', ')
          into partial_docs_lit
        from unnest(partial_course_docs) as doc_id;
        branch_join := format(' join public.courses co on co.id = %L', cid);
        branch_extra_filter := branch_extra_filter
          || ' and (c.document_id <> all(array[' || partial_docs_lit
          || ']::text[]) or public.corpus_final_scope_allows(co.final_scope, c.document_id, c.page))';
      end if;

      sem_branches := array_append(
        sem_branches,
        format(
          $q$(
            select c.course, c.document_id, c.page, c.embedding <=> $1 as distance
            from public.chunks c%s
            where c.course = %L
              and c.embedding is not null
              and c.purpose <> 'noncontent'%s%s%s
            order by c.embedding <=> $1
            limit 150
          )$q$,
          branch_join,
          cid,
          sem_doc_filter,
          sem_purpose_filter,
          branch_extra_filter
        )
      );
    end loop;

    if coalesce(cardinality(sem_branches), 0) = 1 then
      cte_parts := array_append(
        cte_parts,
        'semantic as ' || sem_branches[1]
      );
      rank_parts := array_append(
        rank_parts,
        $q$select s.course, s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
          from semantic s
          group by 1, 2, 3$q$
      );
    elsif coalesce(cardinality(sem_branches), 0) > 1 then
      cte_parts := array_append(
        cte_parts,
        'semantic_union as (' || array_to_string(sem_branches, ' union all ') || ')'
      );
      cte_parts := array_append(
        cte_parts,
        $q$semantic as (
          select su.course, su.document_id, su.page, su.distance
          from semantic_union su
          order by su.distance
          limit 150
        )$q$
      );
      rank_parts := array_append(
        rank_parts,
        $q$select s.course, s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
          from semantic s
          group by 1, 2, 3$q$
      );
    else
      has_vector := false;
    end if;
  end if;

  if not has_vector and not has_keywords and not has_requested_page then
    return;
  end if;

  if has_keywords then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$lex_candidates as (
          select p.course, p.document_id, p.page, p.search
          from public.pages p
          join public.courses co
            on co.id = p.course
          join public.documents d
            on d.course = p.course
           and d.id = p.document_id
          where p.course in (%s)
            and p.purpose <> 'noncontent'%s%s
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
        quoted_courses,
        lex_purpose_filter,
        lex_doc_filter
      )
    );
    rank_parts := array_append(
      rank_parts,
      $q$select l.course, l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l$q$
    );
  end if;

  if has_vector or has_keywords then
    cte_parts := array_append(
      cte_parts,
      'ranks as (' || array_to_string(rank_parts, ' union all ') || ')'
    );
    cte_parts := array_append(
      cte_parts,
      $q$ranked as (
        select r.course, r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
        from ranks r
        group by 1, 2, 3
      ),
      ranked_top as (
        select r.course, r.document_id, r.page, r.score
        from ranked r
        order by r.score desc, r.course asc, r.document_id asc, r.page asc
        limit $5
      )$q$
    );
    union_parts := array_append(
      union_parts,
      'select course, document_id, page, score from ranked_top'
    );
  end if;

  if has_requested_page then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$page_match as (
          select p.course, p.document_id, p.page, 0::float8 as score
          from public.pages p
          join public.courses co
            on co.id = p.course
          join public.documents d
            on d.course = p.course
           and d.id = p.document_id
          where p.course in (%s)
            and p.page = $6
            and p.purpose <> 'noncontent'%s%s
            and btrim(p.body) <> ''
            and coalesce(d.metadata->>'kind', '') not in ('exam', 'exam-key', 'assignment-key', 'scope-guide')
            and public.corpus_final_scope_allows(co.final_scope, p.document_id, p.page)
        )$q$,
        quoted_courses,
        lex_purpose_filter,
        lex_doc_filter
      )
    );
    union_parts := array_append(
      union_parts,
      'select course, document_id, page, score from page_match'
    );
  end if;

  cte_parts := array_append(
    cte_parts,
    'combined as (select u.course, u.document_id, u.page, max(u.score)::float8 as score from ('
      || array_to_string(union_parts, ' union all ')
      || ') u group by 1, 2, 3)'
  );

  sql_text := 'with '
    || array_to_string(cte_parts, ', ')
    || $q$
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
      order by t.score desc, t.course asc, t.document_id asc, t.page asc
    $q$;

  return query execute sql_text
    using query_vector, lex_query, doc_ids, allowed_purposes, clamped_limit, requested_page;
end $$;

revoke all on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) from public, anon, authenticated;
grant execute on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) to service_role;
