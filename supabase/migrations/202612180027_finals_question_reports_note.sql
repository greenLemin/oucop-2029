-- Store optional student context notes on study.finals_question_reports for
-- AI review evidence grounding and owner triage.

ALTER TABLE study.finals_question_reports
  ADD COLUMN IF NOT EXISTS note text;
