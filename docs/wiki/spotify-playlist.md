---
title: Spotify Playlist
updated: 2026-12-24
related: [[spotify-dependency]], [[data-model]], [[api-routes]], [[infra-and-ops]]
---

# Spotify Playlist

Each user can have one public Spotify playlist at a fixed link. Every update **replaces** its
songs with the user's current Feed. Users never connect Spotify: one Flipside account owns
every playlist.

## The Feed's list (`FeedQueue.load`, `lib/feed-queue`)
The Feed is one saved, ordered list of 20 artists, `users.feed_artist_ids`. The page, the append poll and
the playlist all read it through `FeedQueue.load`, so they can't disagree. The rules are in `nextFeedList`
(`lib/feed/list.ts`):
- A list that is still filling takes new artists at its end. A full list ignores them: they wait in reserve.
- Rating or skipping takes an artist off the screen at the next load, never off the list or the playlist.
- With fewer than 8 (`FEED_LOW`) unrated, the unrated ones lead a new list, filled from the reserve. If that
  is not enough, the client asks for another build. The playlist button never triggers this (`keep`): the old
  list is still on screen.
- Regenerate and the Wednesday job (`FeedQueue.replacing`) clear the list, so the next read starts a new one. A settings change never does (#294).
- A list is saved only if nobody else changed it meanwhile; otherwise it is worked out again from theirs.

## Flow (`assemblePlaylist`, `lib/playlist/assemble.ts`)
1. Every artist on the list, rated or not, up to 3 previews each (`shownTracks`, the rule the card uses).
   At most 60 songs, so a replace is one `PUT /playlists/{id}/items` (limit 100).
2. Match each preview to a Spotify track (`lib/playlist/match.ts`): one search per artist, then one per
   song it missed, one at a time with a short gap. Only the same title **and** artist counts, after folding
   case, accents, punctuation and "feat." credits. Never the top hit. Answers are cached for all users in
   `spotify_track_matches`; a miss is retried after 30 days.
   Searching gives up after 45 seconds; the next press carries on from what was found.
3. Create the playlist if there is none (or the stored one is a 404) and save its id **before**
   writing songs. If Spotify fails during matching, nothing is written and the old songs stay.
4. Save the list it was made from (`playlist_artist_ids`) and stamp `weekly_playlist_updated_at`.
   A failed write is logged and still counts as success.
5. Log `[playlist] updated artists= songs= missingArtists= searches= ms=`.

## Triggers
- **The button** (`PlaylistStrip` on the Feed, `PlaylistPanel` in Settings): **Make my Spotify playlist**, then
  **Update playlist** whenever the Feed has an artist the playlist was not made from (`FeedQueue.changedSince` / `listChangedSince`), then **Open
  playlist**. On the Feed **Open** stays, across visits, until it has been pressed once after each update
  (remembered per device, `lib/playlist/opened.ts`), next to **Update playlist** if the Feed changes meanwhile; then
  the strip is hidden. Any link to the playlist in the app counts as opening it. The link is also on the Feed's last page. Making it from the Feed turns the Thursday update on.
- **Regenerate** asks first when there is a playlist: **Regenerate and update playlist** or **Regenerate only**.
  Nothing updates a playlist without one of these presses or the Thursday switch.
- All call `POST /api/playlist/send`. `playlist_requested_at` is the per-user lock, written only by `lib/playlist/lock.ts` (`claimTurn(…, { wait })` gives a `PlaylistTurn`: `keepAlive`, `release("done" | "failed" | "back off")`; the outcome's stamp is also the Thursday job's queue order), released when the run ends
  (kept for the rest of its 10 minutes if Spotify asked us to back off; the Thursday job frees it after any other failure, so the button still works). Account deletion takes the same lock before it empties the playlist. A second press during a run, after a reload or on another
  device, waits up to 60 seconds for it and answers with the finished playlist. If the Feed was generated in the last 40 seconds and is not
  full, the route waits for it (`FeedQueue.loadWhole`). A Feed read that left artists out (`Feed.partial`, the preview cache unread) makes no playlist: the button reports a failure and the weekly job leaves the user for a later run (#291). With nothing new it answers without calling Spotify.
- **Daily limit**: `DAILY_UPDATES` in `lib/playlist/limit.ts` (5 a person, by Eastern date; the Thursday job does
  not count). `null` turns it off everywhere, including the Regenerate box.
- **Thursday update** (switch in Settings and onboarding, off until a playlist is made from the Feed):
  `/api/cron/weekly-playlist` takes opted-in users with no update since the latest Thursday, midnight Eastern,
  whose Feed has changed. Someone already up to date gets `weekly_playlist_checked_at` and is left alone until
  next Thursday, so a later **Regenerate only** stays theirs. It shares the rest out over that night's hourly runs (`shareOf`). One run on every other
  night picks up leftovers. It generates artists first when the list is short, skips a user whose Feed has under
  `MIN_FRESH_CARDS` (5) and already has a playlist, and answers 500 when the grant is dead.

The day before, `/api/cron/weekly-feed` regenerates everyone's Feed ([[infra-and-ops]]).

Deleting an account empties its playlist first, best effort.

## The owner account
`npx tsx scripts/connect-spotify-owner.ts` (PKCE on `http://127.0.0.1:8888/callback`) stores the
grant in `spotify_owner_grant`, encrypted with its own key, `SPOTIFY_GRANT_KEY` (not the username key). **Spotify ends a grant 180 days after approval**; run the
script again before then. `lib/spotify/owner.ts` refreshes access tokens and saves rotated ones.

The feature is off (no strip, no panel, no job) unless `SPOTIFY_CLIENT_ID`,
`FLIPSIDE_SPOTIFY_ACCOUNT_ID` and `SPOTIFY_GRANT_KEY` are set and migrations 0046 and 0047 are applied.

## Limits
Spotify does not publish its quota, and all apps on one developer account share it. A 429 with
`QUOTA_EXCEEDED` is never retried. `GET /artists/{id}/top-tracks` was removed in February 2026, so
search is the only way to match.
