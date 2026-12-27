-- Lightweight catalog lookup RPCs for drill availability, single-question
-- shared-bank classification, and drill ID resolution without transferring
-- full course JSONB payloads.

create or replace function public.course_has_drill_pool(
  course_id text,
  exam_versions text[] default null,
  active_objective_ids text[] default null
)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1
    from public.drills d
    where d.course = course_id
      and coalesce((d.payload->>'archived')::boolean, false) = false
      and (
        active_objective_ids is null
        or not exists (
          select 1
          from jsonb_array_elements_text(
            case
              when jsonb_typeof(d.payload->'objectiveIds') = 'array' then d.payload->'objectiveIds'
              else '[]'::jsonb
            end
          ) as oid
          where oid is null or not (oid = any(active_objective_ids))
        )
      )
  ) or (
    exam_versions is not null
    and cardinality(exam_versions) > 0
    and exists (
      select 1
      from public.practice_questions pq
      where pq.course = course_id
        and pq.version = any(exam_versions)
        and coalesce((pq.payload->>'archived')::boolean, false) = false
        and (
          active_objective_ids is null
          or not exists (
            select 1
            from jsonb_array_elements_text(
              case
                when jsonb_typeof(pq.payload->'objectiveIds') = 'array' then pq.payload->'objectiveIds'
                else '[]'::jsonb
              end
            ) as oid
            where oid is null or not (oid = any(active_objective_ids))
          )
        )
    )
  );
$$;

revoke all on function public.course_has_drill_pool(text, text[], text[]) from public, anon, authenticated;
grant execute on function public.course_has_drill_pool(text, text[], text[]) to service_role;

create or replace function public.course_is_shared_question(
  course_id text,
  question_id text,
  active_objective_ids text[] default null
)
returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1
    from public.practice_questions pq
    where pq.course = course_id
      and pq.payload->>'id' = question_id
  ) or exists (
    select 1
    from public.drills d
    where d.course = course_id
      and d.payload->>'id' = question_id
      and coalesce((d.payload->>'archived')::boolean, false) = false
      and (
        active_objective_ids is null
        or not exists (
          select 1
          from jsonb_array_elements_text(
            case
              when jsonb_typeof(d.payload->'objectiveIds') = 'array' then d.payload->'objectiveIds'
              else '[]'::jsonb
            end
          ) as oid
          where oid is null or not (oid = any(active_objective_ids))
        )
      )
  );
$$;

revoke all on function public.course_is_shared_question(text, text, text[]) from public, anon, authenticated;
grant execute on function public.course_is_shared_question(text, text, text[]) to service_role;

create or replace function public.course_drill_ids(course_id text)
returns text[]
language sql
stable
set search_path = public
as $$
  select coalesce(
    array(
      select d.payload->>'id'
      from public.drills d
      where d.course = course_id
        and d.payload->>'id' is not null
      order by d.ordinal
    ),
    '{}'::text[]
  );
$$;

revoke all on function public.course_drill_ids(text) from public, anon, authenticated;
grant execute on function public.course_drill_ids(text) to service_role;
