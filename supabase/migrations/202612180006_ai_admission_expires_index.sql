CREATE INDEX IF NOT EXISTS finals_ai_admission_expires ON study.finals_ai_admissions (expires_at);
CREATE INDEX IF NOT EXISTS finals_ai_active_expires ON study.finals_ai_active (expires_at);
