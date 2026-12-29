-- Forward-only migration: expose per-branch semantic_similarity from
-- public.workspace_hybrid_search alongside the existing fused RRF score so
-- workspace chat ranking can enforce the calibrated semantic cosine floor
-- instead of scoring raw RRF rank fusion.
--
-- Preserves dynamic PL/pgSQL %L course dispatch, hnsw.iterative_scan =
-- 'relaxed_order', partial HNSW index scan (order by c.embedding <=> $1 limit 150),
-- final_scope pre-resolution, doc_ids-gated bounded page_match, and
-- service_role-only execution privileges from
-- 202612180028_bound_workspace_hybrid_page_match.sql.

set search_path = public, extensions;

drop function if exists public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int);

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
  score float8,
  semantic_similarity float8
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
  has_requested_page boolean := requested_page is not null
    and requested_page > 0
    and doc_ids is not null
    and cardinality(doc_ids) > 0;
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
        $q$select
            s.course,
            s.document_id,
            s.page,
            row_number() over (order by min(s.distance)) as pos,
            (1.0 - min(s.distance))::float8 as semantic_similarity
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
        $q$select
            s.course,
            s.document_id,
            s.page,
            row_number() over (order by min(s.distance)) as pos,
            (1.0 - min(s.distance))::float8 as semantic_similarity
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
      $q$select
          l.course,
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
      $q$ranked as (
        select
          r.course,
          r.document_id,
          r.page,
          sum(1.0 / (60 + r.pos))::float8 as score,
          max(r.semantic_similarity)::float8 as semantic_similarity
        from ranks r
        group by 1, 2, 3
      ),
      ranked_top as (
        select r.course, r.document_id, r.page, r.score, r.semantic_similarity
        from ranked r
        order by r.score desc, r.course asc, r.document_id asc, r.page asc
        limit $5
      )$q$
    );
    union_parts := array_append(
      union_parts,
      'select course, document_id, page, score, semantic_similarity from ranked_top'
    );
  end if;

  if has_requested_page then
    cte_parts := array_append(
      cte_parts,
      format(
        $q$page_match as (
          select
            p.course,
            p.document_id,
            p.page,
            0::float8 as score,
            null::float8 as semantic_similarity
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
          order by p.course asc, p.document_id asc, p.page asc
          limit $5
        )$q$,
        quoted_courses,
        lex_purpose_filter,
        lex_doc_filter
      )
    );
    union_parts := array_append(
      union_parts,
      'select course, document_id, page, score, semantic_similarity from page_match'
    );
  end if;

  cte_parts := array_append(
    cte_parts,
    'combined as (select u.course, u.document_id, u.page, max(u.score)::float8 as score, max(u.semantic_similarity)::float8 as semantic_similarity from ('
      || array_to_string(union_parts, ' union all ')
      || ') u group by 1, 2, 3)'
  );

  sql_text := 'with '
    || array_to_string(cte_parts, ', ')
    || $q$
      select t.course, t.document_id, t.page, p.purpose, p.body, t.score, t.semantic_similarity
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
