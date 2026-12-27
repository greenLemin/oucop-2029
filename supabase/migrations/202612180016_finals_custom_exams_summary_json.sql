-- Materialize compact library summary metadata on study.finals_custom_exams so
-- listSaved pagination avoids transferring and parsing full state blobs.

ALTER TABLE study.finals_custom_exams
  ADD COLUMN IF NOT EXISTS summary_json text;

UPDATE study.finals_custom_exams AS e
SET summary_json = (
  jsonb_build_object(
    'hasPending', (s.doc ? 'pending' AND jsonb_typeof(s.doc->'pending') <> 'null'),
    'settings', s.doc->'settings',
    'issue', COALESCE(s.doc->'issue', 'null'::jsonb),
    'readyCount', CASE
      WHEN jsonb_typeof(s.doc->'questions') = 'array' THEN jsonb_array_length(s.doc->'questions')
      ELSE 0
    END,
    'calculationsReady', COALESCE((
      SELECT count(*)::int
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(s.doc->'questions') = 'array' THEN s.doc->'questions'
          ELSE '[]'::jsonb
        END
      ) AS q
      WHERE jsonb_typeof(q->'fields') = 'array'
        AND jsonb_array_length(q->'fields') > 0
    ), 0)
  )
  || CASE
       WHEN s.doc ? 'pause' AND jsonb_typeof(s.doc->'pause') = 'object'
       THEN jsonb_build_object('pause', s.doc->'pause')
       ELSE '{}'::jsonb
     END
  || CASE
       WHEN s.doc ? 'providerFailure' AND jsonb_typeof(s.doc->'providerFailure') = 'object'
       THEN jsonb_build_object('providerFailure', s.doc->'providerFailure')
       ELSE '{}'::jsonb
     END
)::text
FROM (
  SELECT id, state::jsonb AS doc
  FROM study.finals_custom_exams
  WHERE summary_json IS NULL
) AS s
WHERE e.id = s.id
  AND e.summary_json IS NULL;
