-- Read-only runtime schema parity snapshot RPC restricted to service_role.
-- Returns applied Supabase migration versions, installed extensions/schemas/roles,
-- non-extension public routine signatures and EXECUTE privilege flags, required
-- public/study columns, and public/study index validity/access method metadata.
-- Uses SECURITY DEFINER so service_role can inspect supabase_migrations.schema_migrations
-- and private study schema metadata without broadening role privileges.

create or replace function public.schema_parity_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_migrations_table_exists boolean := (to_regclass('supabase_migrations.schema_migrations') is not null);
  v_applied_migrations jsonb := '[]'::jsonb;
begin
  if v_migrations_table_exists then
    execute 'select coalesce(jsonb_agg(version::text order by version::text), ''[]''::jsonb) from supabase_migrations.schema_migrations'
      into v_applied_migrations;
  end if;

  return jsonb_build_object(
    'extensions', coalesce((
      select jsonb_agg(e.extname order by e.extname)
      from pg_catalog.pg_extension e
    ), '[]'::jsonb),
    'schemas', coalesce((
      select jsonb_agg(s.schema_name order by s.schema_name)
      from information_schema.schemata s
    ), '[]'::jsonb),
    'roles', coalesce((
      select jsonb_agg(r.rolname order by r.rolname)
      from pg_catalog.pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
    ), '[]'::jsonb),
    'migrationsTableExists', v_migrations_table_exists,
    'appliedMigrations', coalesce(v_applied_migrations, '[]'::jsonb),
    'functions', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'schema', n.nspname,
          'name', p.proname,
          'signature', p.oid::regprocedure::text,
          'argTypes', coalesce((
            select jsonb_agg(pg_catalog.format_type(u.arg_type, null) order by u.ord)
            from unnest(p.proargtypes) with ordinality as u(arg_type, ord)
          ), '[]'::jsonb),
          'argCount', p.pronargs,
          'serviceRoleExecute', case
            when exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role')
            then has_function_privilege('service_role', p.oid, 'EXECUTE')
            else false
          end,
          'anonExecute', case
            when exists (select 1 from pg_catalog.pg_roles where rolname = 'anon')
            then has_function_privilege('anon', p.oid, 'EXECUTE')
            else false
          end,
          'authenticatedExecute', case
            when exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated')
            then has_function_privilege('authenticated', p.oid, 'EXECUTE')
            else false
          end,
          'publicExecute', exists (
            select 1
            from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) as acl
            where acl.grantee = 0
              and acl.privilege_type = 'EXECUTE'
          )
        )
        order by p.oid::regprocedure::text
      )
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.prokind in ('f', 'p')
        and not exists (
          select 1
          from pg_catalog.pg_depend d
          where d.classid = 'pg_catalog.pg_proc'::regclass
            and d.objid = p.oid
            and d.deptype = 'e'
        )
    ), '[]'::jsonb),
    'columns', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'schema', c.table_schema,
          'table', c.table_name,
          'column', c.column_name,
          'dataType', c.data_type,
          'isGenerated', c.is_generated
        )
        order by c.table_schema, c.table_name, c.column_name
      )
      from information_schema.columns c
      where c.table_schema in ('public', 'study')
    ), '[]'::jsonb),
    'indexes', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'schema', n.nspname,
          'table', t.relname,
          'name', i.relname,
          'isValid', idx.indisvalid,
          'isReady', idx.indisready,
          'accessMethod', am.amname
        )
        order by n.nspname, i.relname
      )
      from pg_catalog.pg_index idx
      join pg_catalog.pg_class i on i.oid = idx.indexrelid
      join pg_catalog.pg_class t on t.oid = idx.indrelid
      join pg_catalog.pg_namespace n on n.oid = i.relnamespace
      join pg_catalog.pg_am am on am.oid = i.relam
      where n.nspname in ('public', 'study')
    ), '[]'::jsonb)
  );
end
$$;

revoke all on function public.schema_parity_status()
  from public, anon, authenticated;
grant execute on function public.schema_parity_status()
  to service_role;
