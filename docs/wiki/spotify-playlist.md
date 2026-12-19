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
- **The Feed button** (`PlaylistStrip`, top of every layout): opens the playlist. Before there is one it reads
  **Make my Spotify playlist**: it sends, and turns the Thursday update on.
- **Send playlist now** (Settings): updates it at once and leaves the Thursday switch alone.
- Both call `POST /api/playlist/send`. `playlist_requested_at` is a 10-minute cooldown and also the per-user
  lock. A failure releases it, except when Spotify asked us to back off. If the Feed was generated in the
  last 20 seconds the route waits for it to fill, so an early click does not send three artists.
- **Thursday update** (switch in Settings and onboarding, off until a playlist is made from the Feed):
  `/api/cron/weekly-playlist` takes opted-in users with no update since the latest Thursday, midnight Eastern,
  and shares them out over that night's hourly runs (`shareOf`). One run on every other night picks up
  leftovers. It generates cards first when fewer than 20 are waiting, skips a user whose Feed has under
  `MIN_FRESH_CARDS` (5) and already has a playlist, and answers 500 when the grant is dead.

The day before, `/api/cron/weekly-feed` regenerates everyone's Feed ([[infra-and-ops]]).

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
