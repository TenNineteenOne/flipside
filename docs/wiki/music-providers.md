---
title: Music Providers & Resilience
updated: 2026-12-24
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
lib/lastfm         ─▶ lib/outbound-call · lib/metrics · lib/supabase
lib/music-provider ─▶ lib/outbound-call · lib/metrics
```

## Last.fm — `lib/lastfm/` (the one Last.fm adapter)

`index.ts` exports `createLastfm(deps?)` and the production instance `lastfm`. It owns the
API key (read at call time), the base URL, per-endpoint timeouts, the shared gate, the
`lastfm_cache` read-through and the per-endpoint live-call counters. Every request is
byte-identical to the pre-#175 fetchers.

| Op | Endpoint | Timeout | Cache | Key missing |
|---|---|---|---|---|
| `tagTopArtists(tag, limit=20)` | `tag.gettopartists` (as-is, then hyphens→spaces retry on empty) | 5s | 7d; empties 12h | a genuinely empty tag is `[]` (negative-cached); a failed call (the real-name retry of an empty slug included), or a body with no `topartists` (#284), THROWS when nothing is stored to answer from (#352): callers skip that tag for this build and log `tag_fail` |
| `similarArtists(name)` | `artist.getSimilar&limit=50` | 8s | 7d; empties not cached | warn once, `[]`; error 6 (unknown artist) is `[]`, any other failed call with nothing stored throws (#349) |
| `artistInfo(name)` | `artist.getInfo&autocorrect=1` | 6s | 7d; not-found (error 6) 12h; transient never | `null`, no cache read; a body with neither `artist` nor `error` is a failure, not a not-found; a failed call with nothing stored throws (an expired not-found does not answer it), never `null` (#284) |
| `searchArtists(q, limit=10)` | `artist.search` | 8s | 7d; empties 12h | `[]`; a failed call with nothing stored throws (onboarding answers 503, or cached hits with `degraded`), and a body with no `artistmatches` is a failure (#284) |
| `hasKey()` | — | — | — | `false` |

The user's listening history (`user.getTopArtists` + `user.getRecentTracks`, 8 s, uncached, throws) is read by
`fetchLastfmPlays` in `lib/history/lastfm.ts`, the Last.fm adapter beside stats.fm's (`lib/history/statsfm.ts`). It
goes through the same live call (`lib/lastfm/live.ts`) and counts as `user` calls.

Deps (`apiKey`, `fetch`, `limiter`, `cache`) are injectable; `lib/lastfm/index.test.ts`
covers key-missing, timeouts, gate/counters and cache read-through with fakes. Integration
tests swap the whole adapter for `lib/recommendation/__fixtures__/fake-lastfm.ts`.

Supporting files: `cache.ts` (Supabase `lastfm_cache`: one read-through, `cached(kind, key, fetchFn)`, for all four
kinds, each kind supplying only how a stored payload reads back and what empty means: 7-day positive, 12h empty
(getSimilar stores no empties; a legacy empty getSimilar row expires on 12 h, not 7 d: harmless), in-process in-flight dedup per kind and key, an expired answer stands in for a
failed call except an expired not-found, and a failure with nothing to answer from throws; `prefetchCacheRows` / `lastfm.prefetch(kind, names)` reads many
getInfo or getSimilar rows in one SELECT, each consumed by that key's next read within 60 s (a partly failed read keeps the rows it found; the other keys read one by one) —
the Feed uses it for every resolve batch's misses and for the seeds' / 2nd-hop similars, and a pull for its genre lookups; reads of one kind asked in the same turn, e.g. a build's tag lookups, also go in one SELECT, and a lone read is the plain one),
`live.ts` (`createLive`: the one live call both adapters use — key, base URL, the gate, the counter tick, timeout, the once-per-process 403 warning, and the answer rule: it resolves only with a readable 2xx body without a Last.fm error code, else throws `LastfmCallError` with the status and code, which a caller reads when a code is an answer, e.g. 6), `types.ts` (`SimilarArtistRef`,
`ArtistEnrichment`, `LastfmArtistCandidate`).

Doorway wiring lives in `lib/artist-identity/lastfm-lookup.ts`: `lastfmResolve` (getInfo as
the name resolver; a failed call rejects and `resolveArtistsByName` logs `search_fail` and skips the name instead of reading it as not found (#352); it already carries genres and popularity, so `buildEnrichArtist` was
deleted on 2026-11-22) and `mergeEnrichment` (the uncalled `pickBestMatch`/`searchAndMatchArtist` search guard was
deleted 2026-11-12).

## Spotify — removed

The adapter, the client token and the seeding script were deleted on 2026-11-23 (#217);
the app makes no Spotify API calls. Its `RateLimited` sentinel, the resolver's retry and
backoff loop and its per-worker polite delay went with it (#350): Last.fm pacing lives only in
`lib/lastfm/live.ts`.

## iTunes — `lib/music-provider/itunes.ts`

`itunesFetch` owns iTunes HTTP; `searchTracksByArtist(name, market, limit)` returns `null` on
breaker-open / failure, `[]` on zero matches (callers must distinguish). It asks for
`entity=song&limit=25` and keeps the tracks by that artist (`sameArtist` in `name-fold.ts`,
shared with Deezer: an exact spelling, NFC and case-folded, wins; else one differing only by
accents; else only by punctuation, #164; see below). When that returns results but none by the
artist and the name is a single word (common-word names such as Low or Cake, where the top 25
are songs titled that), it retries once with `limit=200&attribute=artistTerm`. If that retry
fails the answer is `null`, even when the first page held a variant. Multi-word names are never
retried: no match is the normal answer for an artist iTunes lacks.

The punctuation rule: spaced `&` / `+` read as "and", curly quotes as straight, any hyphen as
another, and `/` as `-` between runs of two or more letters; apostrophes, dots and a word-final
`!` are deleted only from names of two or more parts (space or hyphen). Accepted misses:
one-word names that differ by those marks (`fun` / `fun.`), hyphen against space or nothing
(`Run DMC`, `Tuneyards`), unspaced `&`, commas, a missing "the"; joint credits never match. A
two-part punctuation variant iTunes can play is returned without asking Deezer, even if Deezer
has the exact spelling (asking would cost two requests on every variant match).

## Deezer fallback (#280) — `lib/music-provider/deezer.ts`, `previews.ts`

`searchPreviews(name, limit)` is the one preview lookup: iTunes first, Deezer when iTunes returned `null` (failure, breaker open) or `[]`. iTunes tracks without a preview URL do not count as a hit. Playable Deezer tracks win; `[]` needs both sources to have answered. iTunes `null` stays `null` (a failed lookup). iTunes `[]` with Deezer failing is `UNSURE` (#284): no negative row is written, but it is not counted as a failed lookup, so the Feed can still soften instead of reporting an outage. Such a name is not asked again for 10 minutes on that server instance, so a long Deezer outage does not re-query iTunes on every Feed run. The nightly warm-up goes past them (#291): the breaker keeps its calls off a Deezer that is down. They are not stored, so in a long Deezer outage about 50 names iTunes lacks can still fill each night's pass. Deezer's code 800 (no data) is a miss, not a breaker failure; only quota (code 4) and HTTP/network/parse failures trip it, and the playback route bypasses the breaker. `searchDeezerTracksByArtist` searches `/search/artist`, takes the artist `sameArtist` picks (never just result[0]), then `/artist/{id}/top`. Deezer reports errors as HTTP 200 plus a JSON `error` object (quota is code 4): all count as `null`. Deezer preview links carry a token that expires after about 15 minutes, so stored tracks hold the stable proxy URL `/api/preview/deezer/<trackId>`; that session-gated route fetches a fresh link and answers 302 (only to `https://*.dzcdn.net`). Deezer's terms limit use to private, non-commercial purposes: revisit before any commercial launch.

### Key types (`lib/music-provider/types.ts`)
- `Artist.id` is the internal **uuid** (`artists.id`); `spotifyId` is an optional attribute.
- `Track.source` is `'itunes' | 'deezer'`. `deezer` tracks come from the #280 fallback.
- `Artist.topTracks`: `undefined` = unconfirmed, `[]` = negative cache, `[…]` = confirmed.

## Circuit breakers & limiters

| Mechanism | File | Behavior |
|---|---|---|
| `createOutbound` | `lib/outbound-call.ts` | the one outbound-call module: gate (token bucket, concurrency cap, min gap between dispatch starts), optional breaker (N consecutive failures → open for a cooldown; skipped calls make no request and are not counted; after the cooldown every caller goes through until a result lands), optional call counter, and gate-only calls (gate kept; breaker and counter bypassed). Each source below is an adapter that sets the policy and reports its own breaker failures. The gap is true spacing (a same-tick burst goes out one gap apart) unless `looseSpacing` is set. |
| iTunes | `itunesFetch` in `itunes.ts` | max 5 concurrent, 50ms gap (`looseSpacing`: same-tick callers go out together, #350); breaker 5 / 60s, trips on 403/429, network and parse failures (other HTTP errors such as 5xx are neutral); `/api/open` is gate-only. `null` from `searchTracksByArtist` lets the preview lookup fall back to Deezer. |
| Deezer | `deezerGet` in `deezer.ts` | own breaker (5 / 60s; trips on any non-2xx, network, bad body and quota code 4; code 800 is a definitive miss), max 4 concurrent, 100ms gap (`looseSpacing`); playback is gate-only; counted as `deezerCalls` in `[gen-timing]`. |
| `LASTFM_GATE` | `lib/lastfm/live.ts` | the outbound gate only (Last.fm counts per endpoint itself, no breaker): ~20 req/s bucket (200 burst — one cold generation's blocking window; 50 throttled every cold build, 2026-11-12), max 12 concurrent. The only Last.fm pacing: the resolver adds no delay or retry on top. |
| stats.fm | `statsfmGate` in `lib/history/statsfm.ts` | max 18 concurrent, 5 req/s bucket (80 burst), no breaker: three pulls at once (each at most ~25 requests, 6 at once) never wait, a runaway loop is held to 5/s; a later lifetime page still queued in the gate 6 s into a pull is dropped unsent and uncounted (page 0, the windows and any sent request keep their 8 s timeout), so a crowded gate costs pages, not the answer; each request counts as `statsfm` (history sync, outside any build). |
| MusicBrainz | `createMbLimiter` in `lib/artist-identity/musicbrainz.ts` | one at a time, true 1 req/s between call starts, for the #159 backfill. |
| `api-call-counter.ts` | `lib/metrics/` | measurement only (iTunes / Deezer / stats.fm / Last.fm per endpoint), not a throttle. |
| `rate-limiter.ts` | — | **login** IP rate-limit (unrelated to music APIs). |
| onboarding search limiter | `app/api/onboarding/search` | in-memory 120/min per user (per serverless instance). |

