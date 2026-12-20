-- 0048 — what each connected source says the user likes. Additive and re-runnable.
--        Apply BEFORE the app deploy: generation and Settings read these columns.
--
-- {"at": time of the last good pull, "count": artists seen, "error": why the last pull failed,
--  "liked": [{"name","plays","recent","allTime","genres"}]}   (lib/history/taste.ts)
-- Null: never pulled, or the username changed since.
alter table users
  add column if not exists lastfm_taste jsonb,
  add column if not exists statsfm_taste jsonb;
