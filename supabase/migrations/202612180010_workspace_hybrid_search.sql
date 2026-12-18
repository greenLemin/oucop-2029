set search_path=public,extensions;

-- Multi-course and single-course workspace hybrid search returning bounded
-- top candidate pages (with purpose, body, and RRF score) directly from
-- PostgreSQL using the existing chunks.embedding HNSW index and pages.search
-- dual-FTS GIN index. Body text is joined and filtered post-LIMIT so non-top
-- rows never trigger TOAST detoasting.
drop function if exists public.workspace_hybrid_search(text[],text,halfvec,text[],int,text[]);
create function public.workspace_hybrid_search(
  course_ids text[],
  keywords text,
  query_vector halfvec(512) default null,
  doc_ids text[] default null,
  limit_count int default 40,
  allowed_purposes text[] default array['teaching','reference','formula']
)
returns table(course text,document_id text,page int,purpose text,body text,score float8)
language sql stable set search_path=public,extensions set hnsw.iterative_scan='relaxed_order' as $$
 with semantic as (
  select c.course,c.document_id,c.page,c.embedding <=> query_vector distance
  from public.chunks c
  join public.pages p on p.course=c.course and p.document_id=c.document_id and p.page=c.page
  where c.course=any(course_ids)
    and query_vector is not null
    and c.embedding is not null
    and (doc_ids is null or c.document_id=any(doc_ids))
    and (allowed_purposes is null or p.purpose=any(allowed_purposes))
  order by c.embedding <=> query_vector
  limit 150
 ), lex as (
  select p.course,p.document_id,p.page,ts_rank_cd(p.search,tq.q) weight
  from public.pages p,
    lateral (
      select public.fts_websearch_query('english'::regconfig, keywords)
        || public.fts_websearch_query('simple'::regconfig, keywords) as q
    ) tq
  where p.course=any(course_ids)
    and (doc_ids is null or p.document_id=any(doc_ids))
    and (allowed_purposes is null or p.purpose=any(allowed_purposes))
    and p.search @@ tq.q
  order by weight desc
  limit 150
 ), ranks as (
  select s.course,s.document_id,s.page,row_number() over(order by min(distance)) pos from semantic s group by 1,2,3
  union all select l.course,l.document_id,l.page,row_number() over(order by weight desc) from lex l
 ), top as (
  select r.course,r.document_id,r.page,sum(1.0/(60+r.pos))::float8 score
  from ranks r
  group by 1,2,3
  order by 4 desc
  limit greatest(1,least(limit_count,100))
 )
 select t.course,t.document_id,t.page,p.purpose,p.body,t.score
 from top t
 join public.pages p on p.course=t.course and p.document_id=t.document_id and p.page=t.page
 where btrim(p.body)<>''
 order by t.score desc,t.course,t.document_id,t.page
$$;
revoke all on function public.workspace_hybrid_search(text[],text,halfvec,text[],int,text[]) from public,anon,authenticated;
grant execute on function public.workspace_hybrid_search(text[],text,halfvec,text[],int,text[]) to service_role;
