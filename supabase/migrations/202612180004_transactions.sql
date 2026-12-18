-- Server-only transaction boundary. Values travel separately through EXECUTE USING.
create function public.study_batch(statements jsonb) returns jsonb
language plpgsql security invoker set search_path=pg_catalog,study as $$
declare item jsonb; query text; args jsonb; rec record; rows jsonb; changed bigint; result jsonb:='[]';
begin
 if jsonb_array_length(statements)>500 then raise exception 'Batch too large'; end if;
 if statements::text like '%INSERT INTO finals_ai_admissions%' then
   perform pg_advisory_xact_lock(290010);
 end if;
 for item in select * from jsonb_array_elements(statements) loop
   query:=btrim(item->>'query',E' \n\r\t');
   args:=item->'args';
   if query !~* '^(select|insert into|update|delete from|with)\s' or
      query ~ '(;|--|/\*)' or query !~* '\m(finals_[a-z_]+|chat_[a-z_]+)\M'
   then raise exception 'Invalid study operation'; end if;
   rows:='[]';
   if query ~* '^(select|with recursive)\s|\mreturning\M' then
     for rec in execute query using args loop rows:=rows||jsonb_build_array(to_jsonb(rec)); end loop;
     changed:=jsonb_array_length(rows);
   else
     execute query using args;
     get diagnostics changed=row_count;
   end if;
   result:=result||jsonb_build_array(jsonb_build_object('results',rows,'meta',jsonb_build_object('changes',changed),'success',true));
 end loop;
 return result;
end $$;
revoke all on function public.study_batch from public,anon,authenticated;
grant execute on function public.study_batch to service_role;
