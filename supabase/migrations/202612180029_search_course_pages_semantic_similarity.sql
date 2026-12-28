-- Forward-only migration: expose per-branch semantic_similarity from
-- public.search_course_pages alongside the existing fused RRF score so
-- application retrieval gating can distinguish genuine semantic cosine matches
-- from lexical-only RRF ranks.
--
-- Preserves dynamic PL/pgSQL %L course dispatch, hnsw.iterative_scan =
-- 'relaxed_order', direct chunks.purpose filtering, final_scope pre-resolution,
-- and service_role-only execution privileges from
-- 202612180014_search_rpcs_plpgsql_dispatch.sql.

set search_path = public, extensions;

drop function if exists public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean);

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
  score float8,
  semantic_similarity float8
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
      $q$select
          s.document_id,
          s.page,
          row_number() over (order by min(s.distance)) as pos,
          (1.0 - min(s.distance))::float8 as semantic_similarity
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
      $q$select
          l.document_id,
          l.page,
          row_number() over (order by l.weight desc) as pos,
          null::float8 as semantic_similarity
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
        select
          r.document_id,
          r.page,
          sum(1.0 / (60 + r.pos))::float8 as score,
          max(r.semantic_similarity)::float8 as semantic_similarity
        from ranks r
        group by 1, 2
        order by 3 desc, 1 asc, 2 asc
        limit $5
      )$q$
    );
    union_parts := array_append(
      union_parts,
      'select document_id, page, score, semantic_similarity from ranked_top'
    );
  end if;

  if has_extra_pages then
    cte_parts := array_append(
      cte_parts,
      $q$explicit as (
        select distinct
          k->>'documentId' as document_id,
          (k->>'page')::int as page,
          0::float8 as score,
          null::float8 as semantic_similarity
        from jsonb_array_elements(coalesce($6, '[]'::jsonb)) as k
        where k->>'documentId' is not null
          and (k->>'page') ~ '^[1-9][0-9]*$'
      )$q$
    );
    union_parts := array_append(
      union_parts,
      'select document_id, page, score, semantic_similarity from explicit'
    );
  end if;

  if has_requested_page then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$page_match as (
          select
            p.document_id,
            p.page,
            0::float8 as score,
            null::float8 as semantic_similarity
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
      'select document_id, page, score, semantic_similarity from page_match'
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
            null::float8 as semantic_similarity,
            row_number() over (partition by p.document_id order by p.page asc) as rn
          from public.pages p
          where p.course = %L
            and p.document_id = any($3)
            and p.purpose <> 'noncontent'%s
            and btrim(p.body) <> ''%s
        ),
        scoped_fallback as (
          select s.document_id, s.page, s.score, s.semantic_similarity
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
      'select document_id, page, score, semantic_similarity from scoped_fallback'
    );
  end if;

  cte_parts := array_append(
    cte_parts,
    'combined as (select document_id, page, max(score)::float8 as score, max(semantic_similarity)::float8 as semantic_similarity from ('
      || array_to_string(union_parts, ' union all ')
      || ') u group by document_id, page)'
  );

  sql_text := 'with '
    || array_to_string(cte_parts, ', ')
    || format(
      $q$
      select p.document_id, p.page, p.purpose, p.body, c.score, c.semantic_similarity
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
