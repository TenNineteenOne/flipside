---
title: Music Providers & Resilience
updated: 2026-12-22
related: [[external-apis]], [[generation-engine]], [[spotify-dependency]], [[api-routes]]
---

# Music Providers & Resilience

The adapters between the engines and external music data, plus the circuit breakers /
limiters that keep one generation from self-DDoSing the shared keys. For the services
themselves see [[external-apis]]; for the Spotify-removal analysis see [[spotify-dependency]].

There is **no `MusicProvider` interface** any more (#175 E2). Each upstream has one
honestly named adapter module; nothing "Spotify" does Last.fm work.

## Module layering (#175 E3)

Imports point one way (verified by an import scan; no folder- or file-level cycles):

```
app/ ─▶ lib/cards, lib/client ─▶ lib/recommendation
lib/recommendation ─▶ lib/lastfm · lib/music-provider · lib/artist-identity
lib/history        ─▶ lib/lastfm (incl. its gate, ./limit) · lib/metrics · lib/artist-identity
lib/artist-identity ─▶ lib/lastfm · lib/music-provider (types only)
lib/lastfm         ─▶ lib/limiter · lib/metrics · lib/supabase
lib/music-provider ─▶ lib/itunes-limit (→ lib/limiter) · lib/metrics · lib/preview-source-breaker
```

## Last.fm — `lib/lastfm/` (the one Last.fm adapter)

`index.ts` exports `createLastfm(deps?)` and the production instance `lastfm`. It owns the
API key (read at call time), the base URL, per-endpoint timeouts, the shared gate, the
`lastfm_cache` read-through and the per-endpoint live-call counters. Every request is
byte-identical to the pre-#175 fetchers.

| Op | Endpoint | Timeout | Cache | Key missing |
|---|---|---|---|---|
| `tagTopArtists(tag, limit=20)` | `tag.gettopartists` (as-is, then hyphens→spaces retry on empty) | 5s | 7d; empties 12h | `[]` (negative-cached); a body with no `topartists` is a failure, not an empty tag (#284) |
| `similarArtists(name)` | `artist.getSimilar&limit=50` | 8s | 7d; empties not cached | warn once, `[]`; error 6 (unknown artist) is `[]`, any other failed call with nothing stored throws (#349) |
| `artistInfo(name)` | `artist.getInfo&autocorrect=1` | 6s | 7d; not-found (error 6) 12h; transient never | `null`, no cache read; a body with neither `artist` nor `error` is a failure, not a not-found; `{ throwOnFailure: true }` throws instead of `null` (history id and genre lookups, #284) |
| `searchArtists(q, limit=10)` | `artist.search` | 8s | 7d; empties 12h | `[]`; a failed call with nothing stored throws (onboarding answers 503, or cached hits with `degraded`), and a body with no `artistmatches` is a failure (#284) |
| `hasKey()` | — | — | — | `false` |

The user's listening history (`user.getTopArtists` + `user.getRecentTracks`, 8 s, uncached, throws) is read by
`fetchLastfmPlays` in `lib/history/lastfm.ts`, the Last.fm adapter beside stats.fm's (`lib/history/statsfm.ts`). It
goes through the same gate (`runLastfm`) and counts as `user` calls.

Deps (`apiKey`, `fetch`, `limiter`, `cache`) are injectable; `lib/lastfm/index.test.ts`
covers key-missing, timeouts, gate/counters and cache read-through with fakes. Integration
tests swap the whole adapter for `lib/recommendation/__fixtures__/fake-lastfm.ts`.

Supporting files: `cache.ts` (Supabase `lastfm_cache`: 7-day positive, 12h negative,
in-process in-flight dedup; `prefetchCacheRows` / `lastfm.prefetch(kind, names)` reads many
getInfo or getSimilar rows in one SELECT, each consumed by that key's next read within 60 s —
the Feed uses it for every resolve batch's misses and for the seeds' / 2nd-hop similars),
`limit.ts` (`runLastfm`), `types.ts` (`SimilarArtistRef`,
`ArtistEnrichment`, `LastfmArtistCandidate`).

Doorway wiring lives in `lib/artist-identity/lastfm-lookup.ts`: `lastfmResolve` (getInfo as
the name resolver; it already carries genres and popularity, so `buildEnrichArtist` was
deleted on 2026-11-22) and `mergeEnrichment` (the uncalled `pickBestMatch`/`searchAndMatchArtist` search guard was
deleted 2026-11-12).

## Spotify — removed

The adapter, the client token and the seeding script were deleted on 2026-11-23 (#217);
the app makes no Spotify API calls. `RateLimited` / `isRateLimited` stay in
`lib/music-provider/index.ts`.

## iTunes — `lib/music-provider/itunes.ts`

`itunesFetch` owns iTunes HTTP; `searchTracksByArtist(name, market, limit)` returns `null`
on breaker-open / failure, `[]` on zero matches (callers must distinguish). It asks for
`entity=song&limit=25` and keeps the tracks by exactly that artist (compared NFC-normalised,
case-insensitive); when that returns results but none by the artist and the name is a single
word (common-word names such as Low or Cake, where the top 25 are songs titled that), it
retries once with `limit=200&attribute=artistTerm`. Multi-word names are never retried: no
match is the normal answer for an artist iTunes lacks.

## Deezer fallback (#280) — `lib/music-provider/deezer.ts`, `previews.ts`

`searchPreviews(name, limit)` is the one preview lookup: iTunes first, Deezer when iTunes returned `null` (failure, breaker open) or `[]`. iTunes tracks without a preview URL do not count as a hit. Playable Deezer tracks win; `[]` needs both sources to have answered. iTunes `null` stays `null` (a failed lookup). iTunes `[]` with Deezer failing is `UNSURE` (#284): no negative row is written, but it is not counted as a failed lookup, so the Feed can still soften instead of reporting an outage. Such a name is not asked again for 10 minutes on that server instance, so a long Deezer outage does not re-query iTunes on every Feed run, and the nightly warm-up stops after five of them in a row. Deezer's code 800 (no data) is a miss, not a breaker failure; only quota (code 4) and HTTP/network/parse failures trip it, and the playback route bypasses the breaker. `searchDeezerTracksByArtist` searches `/search/artist`, takes the artist whose name equals the input (NFC, lowercase, trim; never result[0]), then `/artist/{id}/top`. Deezer reports errors as HTTP 200 plus a JSON `error` object (quota is code 4): all count as `null`. Deezer preview links carry a token that expires after about 15 minutes, so stored tracks hold the stable proxy URL `/api/preview/deezer/<trackId>`; that session-gated route fetches a fresh link and answers 302 (only to `https://*.dzcdn.net`). Deezer's terms limit use to private, non-commercial purposes: revisit before any commercial launch.

### Key types (`lib/music-provider/types.ts`)
- `Artist.id` is the internal **uuid** (`artists.id`); `spotifyId` is an optional attribute.
- `Track.source` is `'itunes' | 'spotify' | 'deezer'`. `deezer` tracks come from the #280 fallback.
- `Artist.topTracks`: `undefined` = unconfirmed, `[]` = negative cache, `[…]` = confirmed.

## Circuit breakers & limiters

| Mechanism | File | Behavior |
|---|---|---|
| `itunesBreaker` | instance in `itunes.ts` | threshold 5, 60s; trips on 403/429/timeout; returns `null` so callers fall back to Spotify. |
| `createLimiter` | `lib/limiter.ts` | the generic gate (token bucket / min interval / concurrency) behind both limiters below. |
| iTunes gate | `itunes-limit.ts` | max 5 concurrent, 50ms min spacing. |
| Deezer breaker + gate | `deezer.ts`, `deezer-limit.ts` | own breaker (5 failures, 60s), max 4 concurrent, 100ms spacing; counted as `deezerCalls` in `[gen-timing]`. |
| `runLastfm` | `lib/lastfm/limit.ts` | ~20 req/s bucket (200 burst — one cold generation's blocking window; 50 throttled every cold build, 2026-11-12), max 12 concurrent. The Feed's blocking resolves add no per-worker delay on top. |
| MusicBrainz limiter | `lib/artist-identity/musicbrainz.ts` (`createMbLimiter`) | 1 req/s for the #159 backfill. |
| `api-call-counter.ts` | `lib/metrics/` | measurement only (iTunes / Spotify / Deezer / Last.fm per endpoint), not a throttle. |
| `rate-limiter.ts` | — | **login** IP rate-limit (unrelated to music APIs). |
| onboarding search limiter | `app/api/onboarding/search` | in-memory 120/min per user (per serverless instance). |

`PreviewSourceBreaker.openUntil(ts)` always takes the **max** of current and new expiry — a
shorter retry-after can never shorten an open window.
