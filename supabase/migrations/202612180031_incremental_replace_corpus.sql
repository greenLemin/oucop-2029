-- Incremental replace_corpus: diff incoming pages against existing public.pages
-- rows by (document_id, page, purpose, body) inside a single transaction so
-- unchanged pages retain their existing chunks and embedding vectors, while
-- changed, added, and removed pages regenerate chunks using the existing
-- 1800-char / 1640-stride window and chunkable purpose allowlist.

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

  create temp table if not exists _replace_corpus_incoming (
    document_id text not null,
    page int not null,
    purpose text not null,
    body text not null,
    primary key (document_id, page)
  ) on commit drop;
  truncate table pg_temp._replace_corpus_incoming;

  insert into pg_temp._replace_corpus_incoming (document_id, page, purpose, body)
  select
    v->>'documentId',
    (v->>'page')::int,
    v->>'purpose',
    v->>'text'
  from jsonb_array_elements(items) v;

  -- Remove stale chunks only for removed or modified pages so unchanged pages
  -- keep their existing chunk rows and embedding vectors intact.
  delete from chunks c
  where c.course = course_id
    and exists (
      select 1
      from pages p
      left join pg_temp._replace_corpus_incoming inc
        on inc.document_id = p.document_id and inc.page = p.page
      where p.course = c.course
        and p.document_id = c.document_id
        and p.page = c.page
        and (
          inc.document_id is null
          or p.purpose is distinct from inc.purpose
          or p.body is distinct from inc.body
        )
    );

  -- Delete pages removed from the incoming corpus.
  delete from pages p
  where p.course = course_id
    and not exists (
      select 1
      from pg_temp._replace_corpus_incoming inc
      where inc.document_id = p.document_id and inc.page = p.page
    );

  -- Update only pages whose purpose or body changed (avoids FTS churn on unchanged rows).
  update pages p
  set purpose = inc.purpose,
      body = inc.body
  from pg_temp._replace_corpus_incoming inc
  where p.course = course_id
    and p.document_id = inc.document_id
    and p.page = inc.page
    and (p.purpose is distinct from inc.purpose or p.body is distinct from inc.body);

  -- Insert newly added pages.
  insert into pages (course, document_id, page, purpose, body)
  select course_id, inc.document_id, inc.page, inc.purpose, inc.body
  from pg_temp._replace_corpus_incoming inc
  where not exists (
    select 1
    from pages p
    where p.course = course_id
      and p.document_id = inc.document_id
      and p.page = inc.page
  );

  -- Enforce complete 1..d.pages coverage for every catalog document.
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

  -- Generate chunks for newly added or modified chunkable pages (and any
  -- chunkable page missing chunks), preserving 1800-char / 1640-stride window.
  insert into chunks (id, course, document_id, page, ordinal, purpose, body)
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
    and btrim(p.body) <> ''
    and not exists (
      select 1
      from chunks c
      where c.course = p.course
        and c.document_id = p.document_id
        and c.page = p.page
    );
end $$;

revoke all on function public.replace_corpus(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.replace_corpus(text, text, text, jsonb) to service_role;
