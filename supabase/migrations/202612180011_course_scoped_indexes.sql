-- Transaction-safe migration (safe inside Supabase migration tooling and SQL
-- editor transaction blocks): course-scoped partial HNSW indexes, denormalized
-- chunks.purpose, composite btree_gin index on pages(course, purpose, search),
-- MAIN storage for pages.search, and dynamic plpgsql hybrid_search with
-- validated %L course dispatch.
--
-- Builds on 202612180006_dual_fts_purpose_filter.sql (fts_websearch_query and
-- dual english || simple pages.search) and runs BEFORE
-- 202612180012_nfkc_fts_normalization.sql (PR #234).

set search_path = public, extensions;

-- 1. Enable btree_gin so course and purpose predicates filter inside GIN before
-- heap fetches on public.pages.
create extension if not exists btree_gin with schema extensions;

-- 2. Denormalize purpose onto public.chunks online without rewriting the table
-- or touching existing embeddings / chunks(id) primary key.
alter table public.chunks
  add column if not exists purpose text;

update public.chunks c
set purpose = p.purpose
from public.pages p
where p.course = c.course
  and p.document_id = c.document_id
  and p.page = c.page
  and c.purpose is distinct from p.purpose;

do $$
begin
  if exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'chunks'
      and column_name = 'purpose'
      and is_nullable = 'YES'
  ) then
    if not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.chunks'::regclass
        and conname = 'chunks_purpose_not_null'
    ) then
      alter table public.chunks
        add constraint chunks_purpose_not_null check (purpose is not null) not valid;
    end if;
    alter table public.chunks validate constraint chunks_purpose_not_null;
    alter table public.chunks alter column purpose set not null;
    alter table public.chunks drop constraint chunks_purpose_not_null;
  end if;
end $$;

-- Keep chunks.purpose populated on every replace_corpus run while preserving
-- the chunkable purpose allowlist from 202612180006_dual_fts_purpose_filter.sql.
create or replace function public.replace_corpus(
  course_id text,
  expected_manifest text,
  new_revision text,
  items jsonb
)
returns void
language plpgsql
set search_path = public
as $$
begin
  update courses set revision = new_revision where id = course_id and manifest = expected_manifest;
  if not found then raise exception 'Catalog mismatch'; end if;
  delete from chunks where course = course_id;
  delete from pages where course = course_id;
  insert into pages(course, document_id, page, purpose, body)
  select course_id, v->>'documentId', (v->>'page')::int, v->>'purpose', v->>'text'
  from jsonb_array_elements(items) v;
  if exists (
    select 1
    from documents d
    left join pages p on p.course = d.course and p.document_id = d.id
    where d.course = course_id
    group by d.id, d.pages
    having count(p.page) <> d.pages or max(p.page) <> d.pages
  ) then
    raise exception 'Missing page';
  end if;
  insert into chunks(id, course, document_id, page, ordinal, purpose, body)
  select
    nextval('new_chunk_id'),
    course_id,
    p.document_id,
    p.page,
    i,
    p.purpose,
    substr(p.body, 1 + i * 1640, 1800)
  from pages p
  cross join lateral generate_series(0, greatest(0, ceil((length(p.body) - 1800) / 1640.0)::int)) i
  where p.course = course_id
    and p.purpose in ('teaching', 'reference', 'formula', 'practice', 'key')
    and btrim(p.body) <> '';
end $$;

revoke all on function public.replace_corpus(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.replace_corpus(text, text, text, jsonb) to service_role;

-- 3. Store pages.search inline (MAIN) to reduce out-of-line TOAST detoasting
-- during ts_rank_cd without rewriting public.pages.
alter table public.pages
  alter column search set storage main;

-- 4. Build the composite GIN index before dropping legacy pages_search so
-- lexical retrieval never runs unindexed.
--
-- Recreatable definition: 202612180012_nfkc_fts_normalization.sql (PR #234)
-- rebuilds pages.search via DROP COLUMN search, which also drops this index
-- (and resets search to default storage). That migration must recreate both:
--   alter table public.pages alter column search set storage main;
--   create index if not exists pages_course_purpose_search_gin
--     on public.pages using gin (course, purpose, search);
create index if not exists pages_course_purpose_search_gin
  on public.pages using gin (course, purpose, search);

drop index if exists public.pages_search;

-- 5. Create one course-scoped partial HNSW index per course.
-- The existing global public.chunks_embedding HNSW index is intentionally
-- retained as a fallback so newly added courses remain searchable before a
-- dedicated partial HNSW index is created for them.
create index if not exists chunks_embedding_pharmaceutical_biotechnology
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'pharmaceutical-biotechnology' and embedding is not null;

create index if not exists chunks_embedding_pharmaceutical_care_i_health_module
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'pharmaceutical-care-i-health-module' and embedding is not null;

create index if not exists chunks_embedding_pharmacokinetics
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'pharmacokinetics' and embedding is not null;

create index if not exists chunks_embedding_pharmacy_practice_iii
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'pharmacy-practice-iii' and embedding is not null;

create index if not exists chunks_embedding_principles_of_drug_action_ii
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'principles-of-drug-action-ii' and embedding is not null;

create index if not exists chunks_embedding_public_health_policy
  on public.chunks using hnsw (embedding halfvec_cosine_ops)
  where course = 'public-health-policy' and embedding is not null;

-- 6. Rewrite hybrid_search in plpgsql to validate course_id against public.courses,
-- dispatch with a %L-quoted course literal so the planner picks the matching
-- partial HNSW index and composite GIN index, skip the lexical CTE when keywords
-- are blank, and apply course/purpose/doc_ids filters before ts_rank_cd.
-- Preserves the (document_id text, page int, score float8) return schema and RRF
-- formula for both 5-argument and 6-argument callers.
drop function if exists public.hybrid_search(text, text, halfvec, text[], int);
drop function if exists public.hybrid_search(text, text, halfvec, text[], int, text[]);

create function public.hybrid_search(
  course_id text,
  keywords text,
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 30,
  allowed_purposes text[] default array['teaching', 'reference', 'formula']
)
returns table(document_id text, page int, score float8)
language plpgsql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
declare
  has_vector boolean := query_vector is not null;
  has_keywords boolean := btrim(coalesce(keywords, '')) <> '';
  lex_query tsquery;
  clamped_limit int := greatest(1, least(coalesce(limit_count, 30), 100));
  sem_doc_filter text;
  sem_purpose_filter text;
  lex_doc_filter text;
  lex_purpose_filter text;
  sql_text text;
begin
  if course_id is null or not exists (
    select 1 from public.courses c where c.id = course_id
  ) then
    raise exception 'Invalid course_id: %', coalesce(course_id, '<null>')
      using errcode = 'invalid_parameter_value';
  end if;

  if has_keywords then
    lex_query := public.fts_websearch_query('english'::regconfig, keywords)
      || public.fts_websearch_query('simple'::regconfig, keywords);
    if lex_query is null or lex_query = ''::tsquery then
      has_keywords := false;
    end if;
  end if;

  if not has_vector and not has_keywords then
    return;
  end if;

  if has_vector and not has_keywords then
    sem_doc_filter := case when doc_ids is not null then ' and c.document_id = any($2)' else '' end;
    sem_purpose_filter := case when allowed_purposes is not null then ' and c.purpose = any($3)' else '' end;
    sql_text := format(
      $q$
      with semantic as (
        select c.document_id, c.page, c.embedding <=> $1 as distance
        from public.chunks c
        where c.course = %L
          and c.embedding is not null%s%s
        order by c.embedding <=> $1
        limit 150
      ), ranks as (
        select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
        from semantic s
        group by 1, 2
      )
      select r.document_id, r.page, (1.0 / (60 + r.pos))::float8 as score
      from ranks r
      order by 3 desc
      limit $4
      $q$,
      course_id,
      sem_doc_filter,
      sem_purpose_filter
    );
    return query execute sql_text using query_vector, doc_ids, allowed_purposes, clamped_limit;
    return;
  end if;

  if not has_vector and has_keywords then
    lex_doc_filter := case when doc_ids is not null then ' and p.document_id = any($2)' else '' end;
    lex_purpose_filter := case when allowed_purposes is not null then ' and p.purpose = any($3)' else '' end;
    sql_text := format(
      $q$
      with lex_candidates as (
        select p.document_id, p.page, p.search
        from public.pages p
        where p.course = %L%s%s
          and p.search @@ $1
      ), lex as (
        select lc.document_id, lc.page, ts_rank_cd(lc.search, $1) as weight
        from lex_candidates lc
        order by weight desc
        limit 150
      ), ranks as (
        select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
        from lex l
      )
      select r.document_id, r.page, (1.0 / (60 + r.pos))::float8 as score
      from ranks r
      order by 3 desc
      limit $4
      $q$,
      course_id,
      lex_purpose_filter,
      lex_doc_filter
    );
    return query execute sql_text using lex_query, doc_ids, allowed_purposes, clamped_limit;
    return;
  end if;

  sem_doc_filter := case when doc_ids is not null then ' and c.document_id = any($3)' else '' end;
  sem_purpose_filter := case when allowed_purposes is not null then ' and c.purpose = any($4)' else '' end;
  lex_doc_filter := case when doc_ids is not null then ' and p.document_id = any($3)' else '' end;
  lex_purpose_filter := case when allowed_purposes is not null then ' and p.purpose = any($4)' else '' end;
  sql_text := format(
    $q$
    with semantic as (
      select c.document_id, c.page, c.embedding <=> $1 as distance
      from public.chunks c
      where c.course = %L
        and c.embedding is not null%s%s
      order by c.embedding <=> $1
      limit 150
    ), lex_candidates as (
      select p.document_id, p.page, p.search
      from public.pages p
      where p.course = %L%s%s
        and p.search @@ $2
    ), lex as (
      select lc.document_id, lc.page, ts_rank_cd(lc.search, $2) as weight
      from lex_candidates lc
      order by weight desc
      limit 150
    ), ranks as (
      select s.document_id, s.page, row_number() over (order by min(s.distance)) as pos
      from semantic s
      group by 1, 2
      union all
      select l.document_id, l.page, row_number() over (order by l.weight desc) as pos
      from lex l
    )
    select r.document_id, r.page, sum(1.0 / (60 + r.pos))::float8 as score
    from ranks r
    group by 1, 2
    order by 3 desc
    limit $5
    $q$,
    course_id,
    sem_doc_filter,
    sem_purpose_filter,
    course_id,
    lex_purpose_filter,
    lex_doc_filter
  );
  return query execute sql_text using query_vector, lex_query, doc_ids, allowed_purposes, clamped_limit;
end $$;

revoke all on function public.hybrid_search(text, text, halfvec, text[], int, text[]) from public, anon, authenticated;
grant execute on function public.hybrid_search(text, text, halfvec, text[], int, text[]) to service_role;
