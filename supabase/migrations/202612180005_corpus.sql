create sequence public.new_chunk_id start with 1000000;
grant usage on sequence public.new_chunk_id to service_role;
create function public.replace_corpus(course_id text,expected_manifest text,new_revision text,items jsonb)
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
 where p.course=course_id and btrim(p.body)<>'';
end $$;
revoke all on function public.replace_corpus from public,anon,authenticated;
grant execute on function public.replace_corpus to service_role;
