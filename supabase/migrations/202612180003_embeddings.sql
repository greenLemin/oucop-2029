create function public.save_embeddings(items jsonb) returns int language sql set search_path=public,extensions as $$
with updated as (update chunks c set embedding=(v->>'embedding')::halfvec(512) from jsonb_array_elements(items) v
 where c.id=(v->>'id')::bigint and c.embedding is null returning c.id) select count(*)::int from updated
$$;
revoke all on function public.save_embeddings from public,anon,authenticated;
grant execute on function public.save_embeddings to service_role;
