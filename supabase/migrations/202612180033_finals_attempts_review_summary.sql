-- Materialize compact per-attempt grading summaries on study.finals_attempts so
-- review, coverage, and drill-pool reads avoid transferring and regrading up to
-- 200 full attempt state blobs and referenced custom exam snapshots.

ALTER TABLE study.finals_attempts
  ADD COLUMN IF NOT EXISTS review_summary_json text,
  ADD COLUMN IF NOT EXISTS correction_seq bigint;
