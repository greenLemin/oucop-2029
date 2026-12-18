-- Bounded global guest-step expiry sweep uses expires_at ordering/selection.
create index if not exists finals_guest_step_expires
  on study.finals_guest_steps (expires_at);
