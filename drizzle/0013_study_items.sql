CREATE TABLE IF NOT EXISTS finals_study_items (
  user_id TEXT NOT NULL, course TEXT NOT NULL, id TEXT NOT NULL,
  payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id,course,id)
);
