set search_path = public, extensions;

-- 1. Partition public.chunks by LIST (course) with composite primary key (course, id)
--    and local HNSW indexes per course partition.
drop index if exists public.chunks_embedding;
alter table public.chunks rename to chunks_legacy;
alter table public.chunks_legacy rename constraint chunks_pkey to chunks_legacy_pkey;
alter table public.chunks_legacy rename constraint chunks_course_document_id_page_ordinal_key to chunks_legacy_course_document_id_page_ordinal_key;
alter table public.chunks_legacy rename constraint chunks_course_document_id_page_fkey to chunks_legacy_course_document_id_page_fkey;

create table public.chunks (
  id bigint not null,
  course text not null,
  document_id text not null,
  page int not null,
  ordinal int not null,
  body text not null,
  embedding halfvec(512),
  primary key (course, id),
  foreign key (course, document_id, page) references public.pages (course, document_id, page),
  unique (course, document_id, page, ordinal)
) partition by list (course);

create table public.chunks_pharmaceutical_biotechnology
  partition of public.chunks for values in ('pharmaceutical-biotechnology');
create table public.chunks_pharmaceutical_care_i_health_module
  partition of public.chunks for values in ('pharmaceutical-care-i-health-module');
create table public.chunks_pharmacokinetics
  partition of public.chunks for values in ('pharmacokinetics');
create table public.chunks_pharmacy_practice_iii
  partition of public.chunks for values in ('pharmacy-practice-iii');
create table public.chunks_principles_of_drug_action_ii
  partition of public.chunks for values in ('principles-of-drug-action-ii');
create table public.chunks_public_health_policy
  partition of public.chunks for values in ('public-health-policy');
create table public.chunks_default
  partition of public.chunks default;

insert into public.chunks (id, course, document_id, page, ordinal, body, embedding)
select id, course, document_id, page, ordinal, body, embedding
from public.chunks_legacy;

drop table public.chunks_legacy;

select setval(
  'public.new_chunk_id',
  greatest(1000000, coalesce((select max(id) from public.chunks), 0) + 1),
  false
);

create index chunks_embedding on public.chunks using hnsw (embedding halfvec_cosine_ops);

do $$
declare
  t text;
begin
  foreach t in array array[
    'chunks',
    'chunks_pharmaceutical_biotechnology',
    'chunks_pharmaceutical_care_i_health_module',
    'chunks_pharmacokinetics',
    'chunks_pharmacy_practice_iii',
    'chunks_principles_of_drug_action_ii',
    'chunks_public_health_policy',
    'chunks_default'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;

-- 2. Replace public.hybrid_search with vector-only public.vector_search RPC
--    so queries prune directly to a single course partition without touching public.pages.
drop function if exists public.hybrid_search(text, text, halfvec, text[], int);

create or replace function public.vector_search(
  course_id text,
  query_vector halfvec(512),
  doc_ids text[] default null,
  limit_count int default 60
)
returns table(document_id text, page int, semantic_rank int, distance float8)
language sql
stable
set search_path = public, extensions
set hnsw.iterative_scan = 'relaxed_order'
as $$
  with candidates as (
    select
      c.document_id,
      c.page,
      (c.embedding <=> query_vector)::float8 as distance
    from public.chunks c
    where c.course = course_id
      and query_vector is not null
      and c.embedding is not null
      and (doc_ids is null or c.document_id = any(doc_ids))
    order by c.embedding <=> query_vector
    limit 150
  ),
  pages_ranked as (
    select
      candidates.document_id,
      candidates.page,
      min(candidates.distance) as distance
    from candidates
    group by candidates.document_id, candidates.page
  )
  select
    p.document_id,
    p.page,
    (row_number() over (order by p.distance asc, p.document_id asc, p.page asc))::int as semantic_rank,
    p.distance
  from pages_ranked p
  order by p.distance asc, p.document_id asc, p.page asc
  limit greatest(1, least(coalesce(limit_count, 60), 100))
$$;

revoke all on function public.vector_search(text, halfvec, text[], int) from public, anon, authenticated;
grant execute on function public.vector_search(text, halfvec, text[], int) to service_role;

-- 3. Drop the unused 7.8 MB pages_search GIN index and pages.search generated column.
--    public.pages.body remains intact for full-text lecture grounding.
drop index if exists public.pages_search;
alter table public.pages drop column if exists search;

-- 4. Update save_embeddings and replace_corpus for partitioned public.chunks (PK: course, id).
create or replace function public.save_embeddings(items jsonb)
returns int
language sql
set search_path = public, extensions
as $$
  with updated as (
    update public.chunks c
    set embedding = (v->>'embedding')::halfvec(512)
    from jsonb_array_elements(items) v
    where (v->>'course' is null or c.course = v->>'course')
      and c.id = (v->>'id')::bigint
      and c.embedding is null
    returning c.course, c.id
  )
  select count(*)::int from updated
$$;

revoke all on function public.save_embeddings(jsonb) from public, anon, authenticated;
grant execute on function public.save_embeddings(jsonb) to service_role;

create or replace function public.replace_corpus(
  course_id text,
  expected_manifest text,
  new_revision text,
  items jsonb
)
returns void
language plpgsql
set search_path = public, extensions
as $$
begin
  update public.courses set revision = new_revision where id = course_id and manifest = expected_manifest;
  if not found then raise exception 'Catalog mismatch'; end if;
  delete from public.chunks where course = course_id;
  delete from public.pages where course = course_id;
  insert into public.pages(course, document_id, page, purpose, body)
  select course_id, v->>'documentId', (v->>'page')::int, v->>'purpose', v->>'text'
  from jsonb_array_elements(items) v;
  if exists (
    select 1
    from public.documents d
    left join public.pages p on p.course = d.course and p.document_id = d.id
    where d.course = course_id
    group by d.id, d.pages
    having count(p.page) <> d.pages or max(p.page) <> d.pages
  ) then
    raise exception 'Missing page';
  end if;
  insert into public.chunks(id, course, document_id, page, ordinal, body)
  select
    nextval('public.new_chunk_id'),
    course_id,
    p.document_id,
    p.page,
    i,
    substr(p.body, 1 + i * 1640, 1800)
  from public.pages p
  cross join lateral generate_series(0, greatest(0, ceil((length(p.body) - 1800) / 1640.0)::int)) i
  where p.course = course_id and btrim(p.body) <> '';
end $$;

revoke all on function public.replace_corpus(text, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.replace_corpus(text, text, text, jsonb) to service_role;

-- 5. Add stored tsvector columns and GIN indexes to private chat tables.
alter table study.chat_messages
  add column if not exists search tsvector
  generated always as (to_tsvector('simple', text)) stored;

create index if not exists chat_messages_search
  on study.chat_messages using gin (search);

alter table study.chat_attachment_chunks
  add column if not exists search tsvector
  generated always as (to_tsvector('simple', content)) stored;

create index if not exists chat_attachment_chunks_search
  on study.chat_attachment_chunks using gin (search);
