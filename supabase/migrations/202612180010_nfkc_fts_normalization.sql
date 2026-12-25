set search_path=public;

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

-- Rebuild pages.search so Postgres backfills all stored tsvectors using the
-- updated NFKC-normalized public.pharmacy_search_text helper.
drop index if exists public.pages_search;
alter table public.pages drop column if exists search;
alter table public.pages add column search tsvector generated always as (
  to_tsvector('english', public.pharmacy_search_text(body))
  || to_tsvector('simple', public.pharmacy_search_text(body))
) stored;
create index if not exists pages_search on public.pages using gin(search);
