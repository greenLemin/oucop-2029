-- One round trip for a scoped workspace search. No chat or account data is read.
create or replace function public.chat_passages(scopes jsonb, keywords text, query_embedding extensions.halfvec(512))
returns table(course text, document_id text, page int, purpose text, body text, score float8)
language sql stable security invoker set search_path=pg_catalog,public,extensions as $$
  with allowed as (
    select c.id,s.docs,s.exact_page,s.selected
    from jsonb_to_recordset(scopes) as s(id text,manifest text,docs text[],exact_page int,selected boolean)
    join public.courses c on c.id=s.id and c.manifest=s.manifest
    where cardinality(s.docs)>0 limit 6
  )
  select a.id,hit.document_id,hit.page,hit.purpose,hit.body,hit.score
  from allowed a cross join lateral (
    with ranked as (
      select h.document_id,h.page,h.score
      from public.hybrid_search(a.id,keywords,query_embedding,a.docs,48) h
      where a.exact_page is null
    ), candidates as (
      select r.document_id,r.page,r.score from ranked r
      union all
      -- Exact page lookup and a fallback for selected documents with no keyword hits.
      select d.id,f.page,case when a.exact_page is null then 0 else 1 end
      from unnest(a.docs) d(id) cross join lateral (
        select p.page from public.pages p where p.course=a.id and p.document_id=d.id
          and (a.exact_page is null or p.page=a.exact_page)
          and p.purpose<>'noncontent' and btrim(p.body)<>''
        order by p.page limit 1
      ) f where a.selected
    )
    select p.document_id,p.page,p.purpose,p.body,max(t.score) as score
    from candidates t join public.pages p
      on p.course=a.id and p.document_id=t.document_id and p.page=t.page
    where p.purpose<>'noncontent' and btrim(p.body)<>''
    group by p.course,p.document_id,p.page
    order by score desc,p.document_id,p.page limit 32
  ) hit
$$;
revoke all on function public.chat_passages(jsonb,text,extensions.halfvec) from public,anon,authenticated;
grant execute on function public.chat_passages(jsonb,text,extensions.halfvec) to service_role;
