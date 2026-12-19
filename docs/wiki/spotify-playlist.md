---
title: Spotify Playlist
updated: 2026-12-18
related: [[spotify-dependency]], [[data-model]], [[api-routes]], [[infra-and-ops]]
---

# Spotify Playlist

Each user can have one public Spotify playlist at a fixed link. Every update **replaces** its
songs with the user's current Feed. Users never connect Spotify: one Flipside account owns
every playlist.

## Flow (`assemblePlaylist`, `lib/playlist/assemble.ts`)
1. The top 20 unseen Feed cards, up to 3 previews each (`shownTracks`, the rule the card uses).
   At most 60 songs, so a replace is one `PUT /playlists/{id}/items` (limit 100).
2. Match each preview to a Spotify track (`lib/playlist/match.ts`): search, then accept only the
   same title **and** artist after folding case, accents, punctuation and "feat." credits. Never the
   top hit. Answers are cached for all users in `spotify_track_matches`; a miss is retried after 30 days.
3. Create the playlist if there is none (or the stored one is a 404) and save its id **before**
   writing songs. If Spotify fails during matching, nothing is written and the old songs stay.
4. Stamp `weekly_playlist_updated_at`. A failed stamp is logged and still counts as success.

## Triggers
- **Send playlist now** (strip at the top of the Feed): `POST /api/playlist/send`. `playlist_requested_at`
  is a 10-minute cooldown and also the per-user lock. A failure releases it, except when Spotify
  asked us to back off.
- **Weekly** (Settings switch, off by default): `/api/cron/weekly-playlist` runs daily and takes opted-in
  users with no update since the latest Friday (UTC), so leftovers are done the next day. It
  generates new cards first when fewer than 20 are waiting. It answers 500 when the grant is dead.

Deleting an account empties its playlist first, best effort.

## The owner account
`npx tsx scripts/connect-spotify-owner.ts` (PKCE on `http://127.0.0.1:8888/callback`) stores the
grant in `spotify_owner_grant`, encrypted with its own key, `SPOTIFY_GRANT_KEY` (not the username key). **Spotify ends a grant 180 days after approval**; run the
script again before then. `lib/spotify/owner.ts` refreshes access tokens and saves rotated ones.

The feature is off (no strip, no panel, no job) unless `SPOTIFY_CLIENT_ID`,
`FLIPSIDE_SPOTIFY_ACCOUNT_ID` and `SPOTIFY_GRANT_KEY` are set and migration 0046 is applied.

## Limits
Spotify does not publish its quota, and all apps on one developer account share it. A 429 with
`QUOTA_EXCEEDED` is never retried. `GET /artists/{id}/top-tracks` was removed in February 2026, so
search is the only way to match.
