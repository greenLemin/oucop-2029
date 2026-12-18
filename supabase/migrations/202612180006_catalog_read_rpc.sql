create or replace function public.course_question_bank(course_id text, exam_version text default null)
returns jsonb
language sql
stable
set search_path = public
as $$
  select jsonb_build_object(
    'exams', coalesce((
      select jsonb_object_agg(e.version, coalesce(q.items, '[]'::jsonb))
      from public.practice_exams e
      left join lateral (
        select jsonb_agg(pq.payload order by pq.ordinal) as items
        from public.practice_questions pq
        where pq.course = e.course and pq.version = e.version
      ) q on true
      where e.course = course_id
        and (exam_version is null or e.version = exam_version)
    ), '{}'::jsonb),
    'drills', case
      when exam_version is not null then '[]'::jsonb
      else coalesce((
        select jsonb_agg(d.payload order by d.ordinal)
        from public.drills d
        where d.course = course_id
      ), '[]'::jsonb)
    end
  );
$$;

revoke all on function public.course_question_bank(text, text) from public, anon, authenticated;
grant execute on function public.course_question_bank(text, text) to service_role;
