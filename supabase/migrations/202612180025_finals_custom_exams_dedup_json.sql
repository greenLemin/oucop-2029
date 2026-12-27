-- Materialize compact deduplication metadata on study.finals_custom_exams so
-- previousQuestions avoids transferring and parsing full state blobs, and index
-- ready exams by learner/course recency.

ALTER TABLE study.finals_custom_exams
  ADD COLUMN IF NOT EXISTS dedup_json text;

UPDATE study.finals_custom_exams AS e
SET dedup_json = COALESCE((
  SELECT jsonb_agg(
    CASE
      WHEN jsonb_typeof(q->'fields') = 'array' AND jsonb_array_length(q->'fields') > 0
      THEN jsonb_build_object(
        'stem', COALESCE(q->>'stem', ''),
        'calcLabel', COALESCE(q->'fields'->0->>'label', '')
      )
      ELSE jsonb_build_object(
        'stem', COALESCE(q->>'stem', '')
      )
    END
    ORDER BY ord
  )
  FROM jsonb_array_elements(
    CASE
      WHEN jsonb_typeof(s.doc->'questions') = 'array' THEN s.doc->'questions'
      ELSE '[]'::jsonb
    END
  ) WITH ORDINALITY AS t(q, ord)
), '[]'::jsonb)::text
FROM (
  SELECT id, state::jsonb AS doc
  FROM study.finals_custom_exams
  WHERE status = 'ready'
    AND dedup_json IS NULL
) AS s
WHERE e.id = s.id
  AND e.status = 'ready'
  AND e.dedup_json IS NULL;

CREATE INDEX IF NOT EXISTS finals_saved_exam_learner_ready
  ON study.finals_custom_exams (user_id, course, updated_at DESC)
  WHERE status = 'ready';
