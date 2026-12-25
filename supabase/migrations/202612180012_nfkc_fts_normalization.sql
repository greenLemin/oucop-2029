set search_path=public,extensions;

-- Normalize full-text search input with Unicode NFKC so subscripts, superscripts,
-- U+00B5 micro signs, and vulgar fractions match JavaScript NFKC query terms.
-- NFKC expands ½ to 1⁄2 (U+2044 fraction slash), so fold U+2044 to ASCII '/'
-- after normalization so half-life tokens stay consistent on t1/2.
create or replace function public.pharmacy_search_text(input text)
returns text language sql immutable parallel safe strict set search_path=pg_catalog as $$
  select replace(normalize(input, NFKC), '⁄', '/')
$$;
revoke all on function public.pharmacy_search_text(text) from public,anon,authenticated;
grant execute on function public.pharmacy_search_text(text) to service_role;

-- Reuse public.pharmacy_search_text when building quoted OR websearch tsqueries.
create or replace function public.fts_websearch_query(cfg regconfig, keywords text)
returns tsquery language sql immutable parallel safe set search_path=pg_catalog as $$
  select websearch_to_tsquery(
    cfg,
    coalesce((
      select string_agg('"' || cleaned || '"', ' OR ' order by ord)
      from (
        select translate(btrim(term), '"' || chr(92), '') cleaned, ord
        from regexp_split_to_table(
          public.pharmacy_search_text(coalesce(keywords, '')),
          ' OR '
        ) with ordinality as parts(term, ord)
      ) parts
      where cleaned <> ''
    ), '')
  )
$$;
revoke all on function public.fts_websearch_query(regconfig,text) from public,anon,authenticated;
grant execute on function public.fts_websearch_query(regconfig,text) to service_role;

-- Enable btree_gin before rebuilding the composite index from PR 219 (course-scoped
-- indexes). The rebuilt pages.search below is a stored generated column, so the
-- whole migration takes an ACCESS EXCLUSIVE lock on public.pages and rewrites it
-- once; dropping both old GIN indexes first avoids maintaining them during the rewrite.
create extension if not exists btree_gin with schema extensions;

-- Rebuild pages.search so Postgres backfills all stored tsvectors using the
-- updated NFKC-normalized public.pharmacy_search_text helper.
drop index if exists public.pages_search;
drop index if exists public.pages_course_purpose_search_gin;
alter table public.pages drop column if exists search;
alter table public.pages add column search tsvector generated always as (
  to_tsvector('english', public.pharmacy_search_text(body))
  || to_tsvector('simple', public.pharmacy_search_text(body))
) stored;
-- Preserve PR 219's MAIN storage for pages.search after recreating the column.
alter table public.pages alter column search set storage main;

-- Recreate both GIN indexes transaction-safely (no concurrent builds): the plain
-- pages_search index and PR 219's composite course/purpose/search index with the
-- same name, column order, and no predicate.
create index if not exists pages_search on public.pages using gin(search);
create index if not exists pages_course_purpose_search_gin
  on public.pages using gin (course, purpose, search);
