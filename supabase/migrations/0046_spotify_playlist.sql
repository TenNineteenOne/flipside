-- 0046 — rolling Spotify playlist built from the Feed. Additive, re-runnable, and
--        safe before or after the app deploy: until it is applied the playlist
--        controls stay hidden (lib/playlist/state.ts).
--
-- users: the user's one playlist, the weekly opt-in, when the songs last
-- changed, and the cooldown stamp that also stops two sends running at once.
alter table users
  add column if not exists flipside_playlist_id text,
  add column if not exists weekly_playlist_opt_in boolean not null default false,
  add column if not exists weekly_playlist_updated_at timestamptz,
  add column if not exists playlist_requested_at timestamptz;

-- The Flipside Spotify account's tokens (encrypted by the app). One row per
-- Spotify Client ID, written by scripts/connect-spotify-owner.ts.
create table if not exists spotify_owner_grant (
  client_id text primary key,
  account_id text not null,
  refresh_token text not null,
  access_token text,
  access_expires_at timestamptz,
  authorized_at timestamptz not null default now()
);

-- Shared by all users: which Spotify track a Feed preview is. A null
-- spotify_track_id means "searched, no exact match".
create table if not exists spotify_track_matches (
  source_key text primary key,
  spotify_track_id text,
  checked_at timestamptz not null default now()
);

-- Server-only: RLS on with no policies, and no Data API access for the public roles.
alter table spotify_owner_grant enable row level security;
alter table spotify_track_matches enable row level security;
revoke all on spotify_owner_grant, spotify_track_matches from anon, authenticated;
grant all on spotify_owner_grant, spotify_track_matches to service_role;
