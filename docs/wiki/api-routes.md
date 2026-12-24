---
title: API Routes
updated: 2026-12-22
related: [[generation-engine]], [[music-providers]], [[auth-and-session]], [[data-model]]
---

# API Routes

The HTTP surface under `app/api/`. Auth = NextAuth session cookie via `safeAuth()` (every route
now goes through `safeAuth`, not raw `auth()` — a corrupted session cookie is treated as
signed-out instead of a 500). Mutations enforce CSRF (`enforceSameOrigin`) either through the
wrappers in `lib/api/with-authed-route.ts` or inline. See [[auth-and-session]].

Mutating routes go through `withAuthedCsrfRoute`/`withAuthedJsonRoute` (CSRF → `safeAuth` →
optional JSON body-parse, in that order) as the house pattern. Exceptions that stayed on an
inline preamble because a wrapper would have changed observable behavior (check order or
error-message text):
- `/api/onboarding/resolve` — rate-limits before parsing the body, and its invalid-body error
  is `"Invalid JSON body"`, not the wrapper's generic `"Invalid JSON"`.
- `/api/onboarding/seeds`, `/api/settings/seed-artists` (POST) — invalid-body error is
  `"Invalid JSON body"`, not `"Invalid JSON"`.
- `/api/history/accumulate` — a missing/invalid body falls through to the
  `"source must be 'lastfm' or 'statsfm'"` validation error, not a generic JSON-parse error.

All of the above still adopted `withAuthedCsrfRoute` for the shared CSRF+auth preamble; only
the body-parse step stayed local. GET routes use `withAuthedRoute` (no CSRF). The shell hands
handlers a lazily-created service-role client as `ctx.supabase` (tests mock
`@/lib/supabase/server`). `GET /api/onboarding/search`, `GET /api/history` and
`GET /api/recommendations` moved onto `withAuthedRoute` on 2026-11-22 (the search route no
longer logs `[onboard-search] unauth` before its 401). Crons use
`withCronRoute(tag, handler)` — the single `CRON_SECRET` check.

All three authed wrappers turn a handler's 5xx (or throw) into 401 when the signed-in user's
`users` row no longer exists (account deleted on another device, #222). See [[auth-and-session]].

`lib/api/routes-wrapped.test.ts` reads every `app/api/**/route.ts` and fails if a
`POST`/`PATCH`/`PUT`/`DELETE` export is not written as
`export const X = withAuthedCsrfRoute(` / `withAuthedJsonRoute(` (imported from
`lib/api/with-authed-route`). The only allowlisted file is `auth/[...nextauth]/route.ts`.

## Generation & discovery

| Route | Method | Does | Calls |
|---|---|---|---|
| `/api/recommendations` | GET | the unrated artists on the user's saved Feed list (`FeedQueue.load`, [[spotify-playlist]]), plus headers `X-Feed-Built-At` (when the oldest of them was written; absent with none) and `X-Server-Now`, so a Regenerate whose answer was lost can tell the new Feed from the old one | cache only |
| `/api/recommendations/generate` | POST | `buildFeed` (`"append"`, or `"replace now"` with `?replace=true`); refuses (429) if unexpired unseen ≥60 (with "Underground only", counting only the artists it shows, #285) unless `?replace=true` (checked before the cooldown claim); 401 if the `users` row is gone; 30s per-user cooldown (given back when the build fails: a 500 at once, a 503 once its `after()` part ended, so Try again neither waits on a stopped build nor stacks one on a running one; the only generation-volume limit; accounts per network are capped at sign-in, #218); with `?replace=true` the old unseen, non-dismissed rows are set aside at once (expired, not deleted, so an open card can still be rated); `settle` brings them back if the build left too few artists (see [[generation-engine]]); no `?genre` filter any more; schedules `finish()` (secondary + preview flush, settle, colour) via `after()`; answers `{ count, pending, softenedFilters }` with header `X-Feed-Replaced: true` when it set the old queue aside (`FeedBuild.replaced`) (also with `count` 0: a build of only re-picked waiting rows); `false`: the old queue stays for now, and goes when the background part writes something (`FeedQueue.replacing` settles it); header `X-Feed-Kept: true` (count 0) when some music-source lookups failed and the queue, with unrated cards waiting, was kept as it was (the build verdict's "keep"; the Feed says its Feed is unchanged rather than "No new artists found") | [[generation-engine]], Spotify, iTunes |

## Feedback, saves, history

None of these, and no settings change, clears the Feed queue. Genres (#294), `fameLevel`, thumbs, saves,
undismiss and seed changes reach the next batch through the engine's normal reads.
The `/api/explore/*` routes were removed with the Explore page (2026-11-10, #205).

| Route | Method | Does |
|---|---|---|
| `/api/feedback` | POST | thumbs-up first ensures this week's `user_challenges` row (`ensureCurrentChallenge`) so the RPC can credit it; `rpc_record_feedback_v2`. With `clearDismiss: true` on a Like or Pass (an Undo of a Dismiss over a rating) it then clears `skip_at` alone (only a mark no newer than the request), after the RPC, so `seen_at` stays and a failure leaves the rating stored and the Dismiss in place (`FeedQueue.clearDismissMark`). A `railKey` from an old Explore client is ignored |
| `/api/feedback/[artistId]` | DELETE | soft-deletes the live feedback row (`deleted_at`; undo thumbs) with one update on the service client, 204; `seen_at`, `skip_at` and the challenge are untouched. With `?signal=<thumbs_up\|thumbs_down\|skip>` (the verdict the device showed) the update is conditional on the stored verdict being that one, so a stale device can't remove a newer verdict from another, even one written a moment before; without it (History) whatever is there goes; a bad `signal` is 400; no row matched is 409 with the stored verdict as `signal` (null for none) and changes nothing (the Undo then stops before clearing seen_at, and the device shows that verdict). `rpc_delete_feedback_v2` is no longer called |
| `/api/dismiss/[artistId]` | DELETE | stamps the row's `created_at` = now and `expires_at` = now + 30 days (as the engine's re-queue does, so the returned card outlives the nightly cron; 500 and nothing changed if that fails), then `rpc_clear_dismiss_v2`, 204 |
| `/api/saves` | POST/DELETE | upsert/delete `saves`; POST first ensures this week's challenge row (`ensureCurrentChallenge`) and credits a `save_*` challenge via `rpc_increment_challenge_progress(p_signal 'save')` only when this request made the save row: the write is one insert-or-nothing (`ignoreDuplicates`) that answers with the row it made, so two tabs saving at once credit once and a re-save changes nothing (#349); a failed write answers 500 and credits nothing (#313); response keeps `playlistId: null` (the Spotify-playlist branch was removed in #175) |
| `/api/history` | GET | paginated seen recs + feedback/saves join |
| `/api/history/accumulate` | POST | "Sync now". 15-min cooldown, claimed before the pull; `pullHistory` (`lib/history/pull.ts`) stores the favourites in `users.<source>_taste` and answers `{ history: { at, count } }`; the `listened_artists` rows are saved with it; missing genres and artist ids follow in `after()`. A failed pull returns 502 with the reason (no such profile, private, empty, not answering), keeps the last good favourites and leaves a 1-minute wait |

## Onboarding & settings

| Route | Method | Does |
|---|---|---|
| `/api/onboarding/search` | GET | prefix match on the `artists` table (`name_lower` ILIKE, up to 10); with fewer than 5 hits, tops up from Last.fm `artist.search` (those carry an `lf:` id and `needsResolve: true`, resolved by `/api/onboarding/resolve` on selection). No Spotify call. Queries under 2 characters return an empty list; 120/min per user (in-memory), 429 over that |
| `/api/onboarding/resolve` | POST | resolves a Last.fm-sourced onboarding suggestion to the internal artist uuid: `artists`-table exact-name doorway lookup first, MusicBrainz mbid url-rels fallback → mint under MB's canonical name (client name must match it at ≥0.8 similarity after folding diacritics, else 404; the check is skipped when exactly one name has Latin letters, e.g. "BTS" vs "방탄소년단"); 404 when unresolvable; 30/min per-user in-memory rate limit |
| `/api/onboarding/seeds` | POST | `SeedPicks.add` (`lib/seed-picks/`): 3–200 per request (a repeated id counts once, and the 3 minimum is counted after that); existing + new ≤ 200 total (the `0043` trigger → 400); names from `artists`; an unknown artist → 404, a failed write → `dbError` 500, the same as settings |
| `/api/settings` | PATCH | validate + encrypt usernames + update `users` (401 if no row was updated: deleted account); a Last.fm / stats.fm username drops that source's old favourites and starts a pull, which the answer waits for at most 8 s (usually about 1 s) (`history.<source>` in the body when it made it). `pullHistory(…, trigger)` owns each trigger's decrypt, cooldown and timing: connect 15 s (a second name inside it is pulled once the gap has passed) with the slow half 20 s later; Sync now 15 min with the slow half in `after()`; the nightly cron 15 min, inline; `selectedGenres` is stored without empty strings or duplicates (a NUL character → 400) and a change of genres reaches the next batch only and leaves the Feed queue alone (#294); `fameLevel` → nothing (next batch only); `adventurous` → 400 (`"adventurous is no longer a setting"`, retired); a stats.fm username of only dots → 400; a failed read of the saved username → JSON 500 |
| `/api/settings/seed-artists` | POST/DELETE | manage seeds through `SeedPicks` (POST as onboarding, with 1–200 per request) |
| `/api/account` | DELETE | empties the user's Spotify playlist (`clearPlaylist`, best effort, after waiting up to 60 s for a running playlist update; the clear gets at most 20 s, and is cut shorter to leave the delete 10 s of `maxDuration`, then the account is deleted anyway), then deletes the user (cascade) + signs out; answers 200 `{ success: true }` with the cleared session cookie, no redirect (the client navigates) |
| `/api/playlist/send` | POST | put the current Feed's songs in the user's Spotify playlist; `{ playlistUrl, trackCount, missingArtists, artistIds, updatesLeft }`; one run at a time (a second press waits up to 60 s for the first, then 429); 401 for a deleted account; 5 a day (429) ([[spotify-playlist]]) |

## Misc

| Route | Method | Notes |
|---|---|---|
| `/api/open/[platform]/[artistId]` | GET | **only `apple_music`** — `linkFor` (`lib/external-links.ts`): cached iTunes result (30d) → live iTunes by the `artists` row name (never client `?name`; `itunesFetch` gate-only: no preview breaker, no counter) → search URL; 302 redirect; 404 unknown artist id. `artists.apple_id` is NOT trusted (MB name search, homonym risk) |
| `/api/auth/[...nextauth]` | GET/POST | NextAuth handlers (Credentials only) |
| `/api/cron/recommendations` | GET | **no session** — `CRON_SECRET` Bearer (timing-safe); re-pulls up to 10 connected histories whose last good pull is about a week old (#242, #271); expire >3d unseen not-yet-expired rows, hard-delete >30d expired through `rpc_prune_recommendation_cache` (0045; keeps `skip_at` rows and seen rows the user liked, passed or saved; if the RPC errors or is not applied, nothing is deleted that run), delete `login_attempts` rows older than 24 hours (a failure there is logged, the job still succeeds) |
| `/api/cron/weekly-feed` | GET | **no session** — `CRON_SECRET` Bearer; regenerate every user's Feed on Wednesday ([[infra-and-ops]]) |
| `/api/cron/weekly-playlist` | GET | **no session** — `CRON_SECRET` Bearer; refresh opted-in users' playlists ([[spotify-playlist]]) |

## The "Open in Spotify" path
Spotify links are **client-side, zero-API**: `lib/music-links.getArtistLink('spotify', …)`
returns `https://open.spotify.com/artist/{spotifyArtistId}` from the stored ID. Apple Music
goes through `/api/open/apple_music/[id]` (iTunes resolver + cache); YouTube Music is a
search URL. The `open/[platform]` route 400s on anything but `apple_music`. See
[[pages-and-components]] and [[spotify-dependency]].

## Known issues (verify before relying)
- ~~`history/route.ts` returns `seenArtistIds.length === limit` instead of the correctly-
  computed `hasMore`~~ **FIXED**: `hasMore` is now computed from a `limit + 1` overfetch in
  `lib/history/query.ts` (`getHistoryPage`), shared by `/api/history` and the `/history` page —
  exact at the boundary, no more spurious empty last page.
- `onboarding/search` (120/min), `onboarding/resolve` (30/min) and `open/...` (30/min) per-user rate limiters are **per serverless instance**
  (not global) — both now go through the shared `createWindowLimiter` factory in
  `lib/rate-limiter.ts` (fixed-window, in-memory `Map` per instance). See that file's JSDoc for
  why this is deliberate and what the upgrade path is if it ever needs to be a hard cap.
- `history/accumulate` passes `""` as the Spotify token when client-creds is null → silent
  401s during a throttle.
- `after()` background work (secondary pool + color extraction) is bounded by the function's
  max duration (300 s from the request). A Regenerate has it stopped by 270 s from the request (`FeedBuild.finish(by)`, an absolute time, so the blocking part counts): an `AbortSignal` into `BuildResult.finish`
  at 260 s (no further lookup or write starts), then up to 10 s for it to stop, so the step that brings the old
  queue back after a thin build always runs, and runs after the writes (#285, #352). The colour pass starts no batch after 270 s. The weekly Feed job and the weekly
  playlist's Feed top-up give each user's build the same 270 s counted from the run's start.
