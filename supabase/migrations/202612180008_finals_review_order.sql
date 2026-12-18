CREATE INDEX IF NOT EXISTS finals_review_order
  ON study.finals_review_state (user_id, course, last_submission_at DESC, last_submission_id DESC, question_id);
