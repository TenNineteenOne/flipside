---
title: Spotify Dependency — Analysis
updated: 2026-12-20
related: [[music-providers]], [[external-apis]], [[generation-engine]], [[data-model]]
sources: docs/_sweeps/research-A-deezer-apple.md, research-B-musicbrainz-lastfm.md, research-C-spotify-state.md
---

# Spotify Dependency

Sign-in, onboarding, generation and previews make **no Spotify API calls** (since #217, 2026-11-23). The
Spotify user-token surface went in #175 (restore tag `archive/spotify-user-token`); the old analysis and the plan
that carried it out are in `docs/archive/spotify-removal-plan.md` and `docs/_sweeps/` (history only).

## What Spotify is used for now

- **The rolling playlist**: one Flipside-owned account, never a user's. See [[spotify-playlist]]. It needs
  `SPOTIFY_CLIENT_ID`; the client secret is not used.
- **"Open in Spotify"**: a link built from `artists.spotify_id`, or a Spotify search URL when there is none
  (`lib/music-links.ts`); no API call. A Feed card written before the artist had an id reads the current one from
  `artists` when it loads (`loadFeedCards`, #250). The id is an attribute, not a key: identity is the internal uuid
  (ADR-0001, [[data-model]]) and the MusicBrainz backfill cron fills `spotify_id` ([[infra-and-ops]]).

## What replaced the rest

| Need | Now |
|---|---|
| Similar artists, genres, popularity | Last.fm (`artist.getSimilar`, `artist.getInfo`, listeners via `scaleListeners`) |
| Preview audio | iTunes first, Deezer fallback ([[music-providers]]) |
| Artist search | Last.fm `artist.search` (onboarding), the identity doorway (#157) |
| Spotify id | MusicBrainz url-rels backfill (#159) |
| User history | Last.fm / stats.fm only |

Spotify's Web API lost `popularity`, `followers`, related artists, top tracks and `preview_url` for ordinary apps in
Feb 2026, so it could not come back as a source for any of these.
