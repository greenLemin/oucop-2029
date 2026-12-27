-- Add B-tree expression indexes for shared question ID lookups in
-- public.course_is_shared_question and the PostgREST fallback queries.

create index if not exists practice_questions_course_payload_id
  on public.practice_questions (course, (payload->>'id'));

create index if not exists drills_course_payload_id
  on public.drills (course, (payload->>'id'));

analyze public.practice_questions;
analyze public.drills;
