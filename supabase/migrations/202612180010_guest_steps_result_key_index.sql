-- Active-reference lookups in storage GC filter finals_guest_steps by result_key IN (...) AND expires_at > now.
create index if not exists finals_guest_step_result_key_expires
  on study.finals_guest_steps (result_key, expires_at)
  where result_key is not null;
