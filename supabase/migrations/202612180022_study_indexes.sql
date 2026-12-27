-- Add missing indexes on hot study.* query patterns.

create index if not exists finals_question_reports_reporter_created_at
  on study.finals_question_reports (reporter_id, created_at);

create index if not exists finals_question_corrections_report_id
  on study.finals_question_corrections (report_id)
  where report_id is not null;

create index if not exists finals_attempts_course_submitted_id
  on study.finals_attempts (course, id)
  where submitted_at is not null;
