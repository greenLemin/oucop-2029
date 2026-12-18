set search_path=public,extensions;

-- Rebuild pages.search as a dual english + simple tsvector (normalizing half-life
-- Unicode variants to t1/2), which automatically backfills all existing rows.
drop index if exists public.pages_search;
alter table public.pages drop column search;
alter table public.pages add column search tsvector generated always as (
  to_tsvector('english', translate(replace(body, '½', '1/2'), '⁄₁₂', '/12'))
  || to_tsvector('simple', translate(replace(body, '½', '1/2'), '⁄₁₂', '/12'))
) stored;
create index pages_search on public.pages using gin(search);

-- Remove stale chunks for non-teaching purposes so existing courses benefit
-- immediately without manual re-import.
delete from public.chunks c
using public.pages p
where p.course = c.course
  and p.document_id = c.document_id
  and p.page = c.page
  and p.purpose not in ('teaching', 'reference', 'formula');

-- Restrict replace_corpus to chunk only teaching, reference, and formula pages.
create or replace function public.replace_corpus(course_id text,expected_manifest text,new_revision text,items jsonb)
returns void language plpgsql set search_path=public as $$
begin
 update courses set revision=new_revision where id=course_id and manifest=expected_manifest;
 if not found then raise exception 'Catalog mismatch'; end if;
 delete from chunks where course=course_id;
 delete from pages where course=course_id;
 insert into pages(course,document_id,page,purpose,body)
 select course_id,v->>'documentId',(v->>'page')::int,v->>'purpose',v->>'text' from jsonb_array_elements(items) v;
 if exists(select 1 from documents d left join pages p on p.course=d.course and p.document_id=d.id where d.course=course_id group by d.id,d.pages having count(p.page)<>d.pages or max(p.page)<>d.pages)
 then raise exception 'Missing page'; end if;
 insert into chunks(id,course,document_id,page,ordinal,body)
 select nextval('new_chunk_id'),course_id,p.document_id,p.page,i,substr(p.body,1+i*1640,1800)
 from pages p cross join lateral generate_series(0,greatest(0,ceil((length(p.body)-1800)/1640.0)::int)) i
 where p.course=course_id and p.purpose in ('teaching','reference','formula') and btrim(p.body)<>'';
end $$;
revoke all on function public.replace_corpus(text,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.replace_corpus(text,text,text,jsonb) to service_role;

-- Replace hybrid_search (dropping the 5-argument signature to avoid overload ambiguity)
-- with dual english + simple FTS and purpose filtering on both CTEs.
drop function if exists public.hybrid_search(text,text,halfvec,text[],int);
create function public.hybrid_search(
  course_id text,
  keywords text,
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 30,
  allowed_purposes text[] default array['teaching','reference','formula']
)
returns table(document_id text,page int,score float8)
language sql stable set search_path=public,extensions set hnsw.iterative_scan='relaxed_order' as $$
 with semantic as (
  select c.document_id,c.page,c.embedding <=> query_vector distance
  from chunks c
  join pages p on p.course=c.course and p.document_id=c.document_id and p.page=c.page
  where c.course=course_id
    and query_vector is not null
    and c.embedding is not null
    and (doc_ids is null or c.document_id=any(doc_ids))
    and (allowed_purposes is null or p.purpose=any(allowed_purposes))
  order by c.embedding <=> query_vector
  limit 150
 ), lex as (
  select p.document_id,p.page,ts_rank_cd(p.search,tq.q) weight
  from pages p,
    lateral (
      select websearch_to_tsquery('english',translate(replace(keywords,'½','1/2'),'⁄₁₂','/12'))
        || websearch_to_tsquery('simple',translate(replace(keywords,'½','1/2'),'⁄₁₂','/12')) as q
    ) tq
  where p.course=course_id
    and (doc_ids is null or p.document_id=any(doc_ids))
    and (allowed_purposes is null or p.purpose=any(allowed_purposes))
    and p.search @@ tq.q
  order by weight desc
  limit 150
 ), ranks as (
  select s.document_id,s.page,row_number() over(order by min(distance)) pos from semantic s group by 1,2
  union all select l.document_id,l.page,row_number() over(order by weight desc) from lex l
 )
 select r.document_id,r.page,sum(1.0/(60+r.pos))::float8
 from ranks r
 group by 1,2
 order by 3 desc
 limit greatest(1,least(limit_count,100))
$$;
revoke all on function public.hybrid_search(text,text,halfvec,text[],int,text[]) from public,anon,authenticated;
grant execute on function public.hybrid_search(text,text,halfvec,text[],int,text[]) to service_role;
