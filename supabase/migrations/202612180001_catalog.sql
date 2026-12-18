create extension if not exists vector with schema extensions;
set search_path=public,extensions;
create table courses(id text primary key, manifest text not null, revision text not null, final_scope jsonb);
create table documents(course text references courses, id text, r2_key text unique not null, sha256 text not null, pages int not null, metadata jsonb not null, primary key(course,id));
create table pages(course text, document_id text, page int check(page>0), purpose text not null, body text not null, search tsvector generated always as (to_tsvector('simple',body)) stored, primary key(course,document_id,page), foreign key(course,document_id) references documents);
create index pages_search on pages using gin(search);
create table chunks(id bigint primary key,course text not null,document_id text not null,page int not null,ordinal int not null,body text not null,embedding halfvec(512),foreign key(course,document_id,page) references pages,unique(course,document_id,page,ordinal));
create index chunks_embedding on chunks using hnsw(embedding halfvec_cosine_ops);
create table objectives(course text references courses,id text,payload jsonb not null,primary key(course,id));
create table practice_exams(course text references courses,version text,primary key(course,version));
create table practice_questions(course text,version text,ordinal int,payload jsonb not null,primary key(course,version,ordinal),foreign key(course,version) references practice_exams);
create table drills(course text references courses,ordinal int,payload jsonb not null,primary key(course,ordinal));
do $$ declare t text; begin
 foreach t in array array['courses','documents','pages','chunks','objectives','practice_exams','practice_questions','drills'] loop
 execute format('alter table %I enable row level security',t);
 execute format('revoke all on %I from public,anon,authenticated',t);
 execute format('grant select,insert,update,delete on %I to service_role',t);
 end loop;
end $$;
create function hybrid_search(course_id text,keywords text,query_vector halfvec(512) default null,doc_ids text[] default null,limit_count int default 30)
returns table(document_id text,page int,score float8) language sql stable set search_path=public,extensions set hnsw.iterative_scan='relaxed_order' as $$
 with semantic as (
 select c.document_id,c.page,c.embedding <=> query_vector distance from chunks c where c.course=course_id and query_vector is not null and c.embedding is not null and (doc_ids is null or c.document_id=any(doc_ids)) order by c.embedding <=> query_vector limit 150
 ), lex as (
 select p.document_id,p.page,ts_rank_cd(p.search,q) weight from pages p,websearch_to_tsquery('simple',keywords) q where p.course=course_id and (doc_ids is null or p.document_id=any(doc_ids)) and p.search @@ q order by weight desc limit 150
 ), ranks as (
 select s.document_id,s.page,row_number() over(order by min(distance)) pos from semantic s group by 1,2
 union all select l.document_id,l.page,row_number() over(order by weight desc) from lex l
 ) select r.document_id,r.page,sum(1.0/(60+r.pos))::float8 from ranks r group by 1,2 order by 3 desc limit greatest(1,least(limit_count,100))
$$;
revoke all on function hybrid_search from public,anon,authenticated;
grant execute on function hybrid_search to service_role;
