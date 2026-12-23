---
title: External APIs
updated: 2026-12-22
related: [[music-providers]], [[spotify-dependency]], [[generation-engine]], [[api-routes]]
---

# External APIs

Every external service flipside talks to, and exactly what it provides. Breakers/limiters
are in [[music-providers]]; the replaceability analysis is in [[spotify-dependency]].

## Last.fm — the recommendation brain
Auth: `LASTFM_API_KEY` (public read-only, no OAuth). Every call goes through the one
adapter, `lib/lastfm` (`lastfm.*`): timeouts, the one live call (`lib/lastfm/live.ts`: key, gate, error codes) and its gate (12 concurrent,
~20 req/s, 200 burst), the Supabase `lastfm_cache` read-through (with a batched prefetch; an expired row is served when the live call fails) and per-endpoint counters. See
[[music-providers]].

| Endpoint | Used for | Adapter op → callers |
|---|---|---|
| `artist.getSimilar` | **similar artists** (the discovery graph) | `similarArtists` → `engine.ts` |
| `tag.gettopartists` | top artists per genre tag (seeds, bleed, far pool) | `tagTopArtists` → `engine.ts`, `far-picks.ts`, `taste-signals/start.ts` |
| `artist.getInfo` | doorway name resolve + **genres / listener-count→popularity** | `artistInfo` → `artist-identity/lastfm-lookup.ts`, `history/id-resolver.ts` |
| `artist.search` | onboarding typeahead | `searchArtists` → `app/api/onboarding/search` |
| `user.getTopArtists` (all time, page by page down to 5 plays; `period=12month` and `period=6month`, 500 each), `user.getRecentTracks` (200) | listening history (opt-in) **with real play counts** (#215, #242). The all-time list and either the year or six-month list are required; error 6 = no such user, 17 = private | `fetchLastfmPlays` (`history/lastfm.ts`) → `history/pull.ts` |

**Play counts (#215).** `listened_artists.play_count` holds the source's real count, so the
Feed's "played more than 5 times" filter works after one sync. Last.fm: the all-time
`playcount` of each of the top 500 artists; an artist only in the last 200 recent tracks gets
the number of those tracks. stats.fm: `streams`, when it is a number. `saveListens` stores
the count on insert and only ever **raises** an existing row to it (guarded `play_count < n`
UPDATE; the 23505 conflict fallback does the same), so rows that held the old per-sync counts
correct themselves on the next sync and two sources never lower each other. An artist with no
count (stats.fm `streams: null`, seen on accounts without imported history) is stored as 1
and never raised by re-reading the list: both sources send their whole list on every pull (#348). When the resolver merges a name-only row into an existing
artist row it keeps the higher count (it used to add them), with the same guarded UPDATE (and
raises last_seen_at the same way), so what another sync writes meanwhile is kept. Id/name lists go out at most 200 per request, fewer
when long names would pass the URL limit (`lib/supabase/list-read.ts`, #222).

> Last.fm **artist images are dead** (placeholder star since years ago; confirmed still
> true 2026) and its license excludes images — images come from Spotify today.

## Deezer — preview audio (fallback, #280)
Auth: **none** (keyless public API). `GET api.deezer.com/search/artist` + `/artist/{id}/top` (`lib/music-provider/deezer.ts`), `/track/{id}` for a fresh link (`app/api/preview/deezer/[id]`). Errors arrive as HTTP 200 with a JSON `error` object. Preview links expire after about 15 minutes, so only the same-origin proxy URL is stored. Terms limit use to private, non-commercial purposes. Limit unmeasured. The nightly `preview-warm` cron pre-fills the cache.

## iTunes / Apple — preview audio (primary)
Auth: **none** (free, keyless). All HTTP via `itunesFetch`; through the iTunes outbound call (`lib/outbound-call.ts`: gate + breaker + counter; the `/api/open` link resolver passes `gateOnly`: gate only, no breaker, no call counter).

| Endpoint | Used for | Where |
|---|---|---|
| `search?entity=song` | **30s preview URLs** (primary source) | `itunes.ts:searchTracksByArtist` |
| `search?entity=musicArtist` | Apple Music artist URL resolution (an answered no-match is cached as NULL for 30 days; an http/network/parse failure falls back to the search URL and caches nothing) | `lib/external-links.ts` (`linkFor`) |

Known pain point: ~20 req/min soft limit with erratic **403** throttling (per-IP, so prod's
Vercel IP differs from local) and no `Retry-After`. The official Apple Music API needs a
paid developer JWT.

## Spotify Web API
Login is username-only and the user-token surface (history,
like, save→playlist, OAuth) was deleted in #175 (restore tag `archive/spotify-user-token`).
The client-credentials calls were removed on 2026-11-23. Since 2026-12-18 the only calls are for the
rolling playlist, as the Flipside-owned account ([[spotify-playlist]]).

| Endpoint | Used for | Where | Degrades? |
|---|---|---|---|
| `GET /search?type=track` | matching Feed previews to Spotify tracks | `lib/playlist/match.ts` | old playlist stays |
| `POST /me/playlists`, `PUT /playlists/{id}/items` | the playlist itself | `lib/playlist/assemble.ts` | old playlist stays |
| `POST accounts.spotify.com/api/token` | token refresh | `lib/spotify/owner.ts` | 503 "unavailable" |

> ⚠️ As of **Feb 2026** Spotify removed `popularity`/`followers` from the artist object,
> deprecated `genres`, nulled `preview_url` for client-creds, and removed related-artists /
> recommendations / audio-features / batch-get-artists / top-tracks for non-extended-quota
> apps. So `/search` now returns essentially **ID + name + image**. See [[spotify-dependency]].

## stats.fm — optional history
Auth: none (public per-username; the profile must be public). Undocumented: no API terms or rate
limits were found on stats.fm or its GitHub (checked 2026-12-20; the site's terms cover personal,
non-commercial use). `GET /api/v1/users/{username}/top/artists?range=lifetime|months&limit=500&orderBy=COUNT`
(without `orderBy` it sorts by listening time)
(`months` = about six), and the same with `after=<ms>` for any start date (used for the past year; about 0.5 s,
checked live 2026-12-20 on one public Plus profile, so not known for free accounts). Each item has `streams` (null without imported history), `artist.name`,
`artist.genres` and `artist.externalIds.spotify`. The lifetime list is read
page by page (`offset`) until plays drop to 5, the Feed's limit for a known artist (`lib/history/pages.ts`, the same for Last.fm). **The Spotify ids are deliberately not used:** our
artists are keyed by name, and an id would mint a second row for each (#168). 404 = no such user.
8s timeout from the moment a request queues, no breaker; its own outbound gate (18 concurrent, 5/s, 80 burst: three pulls at once never wait; a pull's reads end within 6 s, so a crowded gate cuts later pages) and a `statsfm` call count. `lib/history/statsfm.ts` → `lib/history/pull.ts`.

## Researched but NOT integrated (candidates)
See `docs/_sweeps/research-*.md` and [[spotify-dependency]]:
- **Deezer** — keyless search + `nb_fan` popularity + images + 30s previews + `/related`.
  ToS: non-commercial, no image caching, expiring preview URLs.
- **MusicBrainz** — keyless (1 req/s, User-Agent required); url-rels return an artist's
  **Spotify URL** → recover the Spotify ID without the Spotify API.
- **ListenBrainz**, **TheAudioDB**, **Discogs**, **Wikidata/Commons** — secondary.
