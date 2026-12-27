set search_path=public,extensions;

-- Ensure btree_gin is available for composite (thread_id, search) and
-- (attachment_id, search) GIN indexes on private study chat tables.
create extension if not exists btree_gin with schema extensions;

-- Store precomputed dual-config NFKC-normalized tsvectors on study.chat_messages
-- and study.chat_attachment_chunks so chat thread search and retrieval avoid
-- per-row runtime to_tsvector() and public.pharmacy_search_text() evaluation.
alter table study.chat_messages
  add column if not exists search tsvector generated always as (
    to_tsvector('english', public.pharmacy_search_text(text))
    || to_tsvector('simple', public.pharmacy_search_text(text))
  ) stored;
alter table study.chat_messages alter column search set storage main;

alter table study.chat_attachment_chunks
  add column if not exists search tsvector generated always as (
    to_tsvector('english', public.pharmacy_search_text(content))
    || to_tsvector('simple', public.pharmacy_search_text(content))
  ) stored;
alter table study.chat_attachment_chunks alter column search set storage main;

-- Build composite btree_gin indexes transaction-safely (no CONCURRENTLY).
create index if not exists chat_messages_thread_search_gin
  on study.chat_messages using gin (thread_id, search);
create index if not exists chat_attachment_chunks_attachment_search_gin
  on study.chat_attachment_chunks using gin (attachment_id, search);
