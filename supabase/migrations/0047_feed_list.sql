-- 0047 — one saved Feed list, shared by the screen and the Spotify playlist. Additive and
--        re-runnable. Apply BEFORE the app deploy: the Feed does not open without it.
--
-- feed_artist_ids       the artists on the user's current Feed, in order (max 20; rated ones stay).
--                       Null: none saved, the next read makes one (lib/recommendation/feed-list.ts).
-- playlist_artist_ids   the list the playlist was last made from; a newer Feed shows "Update playlist".
-- playlist_day / _count how many times the user updated the playlist that day (lib/playlist/limit.ts).
-- weekly_playlist_checked_at  when the Thursday job last found the playlist up to date, so it
--                       leaves it alone for the rest of that week.
alter table users
  add column if not exists feed_artist_ids uuid[],
  add column if not exists playlist_artist_ids uuid[],
  add column if not exists playlist_day date,
  add column if not exists playlist_day_count integer not null default 0,
  add column if not exists weekly_playlist_checked_at timestamptz;
