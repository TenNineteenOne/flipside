---
title: Infra & Ops
updated: 2026-12-24
related: [[auth-and-session]], [[api-routes]], [[data-model]]
---

# Infra & Ops

Config, middleware, cron, color extraction, and operational notes. Deployed on Vercel;
branching model goes feature → Nick/preview/integration, not straight to `main` (Vercel
auto-deploys `main`).

## `next.config.ts`
- **CSP** (static, no nonce): locks `frame-ancestors`, `form-action`, `base-uri`,
  `object-src`; allows `'unsafe-inline'` for scripts/styles (App Router hydration +
  React inline style attributes); `'unsafe-eval'` dev-only.
- **Image `remotePatterns`**: `i.scdn.co`, `*.mzstatic.com`.
- **`optimizePackageImports`**: `lucide-react`, `sonner`.
- **Security headers** everywhere: `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, strict `Referrer-Policy`, HSTS (prod).

## Middleware — `proxy.ts`
Wraps NextAuth `auth()`. Authenticated `/` → `/feed`; unauthenticated `/feed` → `/`, other
protected pages → `/sign-in?from=<path>` (401 for APIs). `/api/cron/*` and `/api/auth/*` are exempt. See
[[auth-and-session]].

## Cron — `vercel.json`
Five jobs, all gated by `Authorization: Bearer <CRON_SECRET>` (`withCronRoute`,
`lib/api/with-authed-route.ts`):
- `GET /api/cron/preview-warm` at `17 2 * * *` (02:17 UTC, #280): confirms previews (iTunes, Deezer fallback) for artists created in the last 14 days that have no `artist_tracks_cache` row, newest first, one lookup every 4 s (aims for about 15 artists a minute; a single-word name can cost 2 iTunes calls, so iTunes can see up to ~30 calls a minute), none started after 200 s, outcomes flushed after every page. Logs `[preview-warm] checked= positive= negative= failed= ms=`.
- `GET /api/cron/mb-backfill` at `0 4 * * *` (04:00 UTC): fills missing external ids on
  `artists` (`spotify_id`, `mbid`) from MusicBrainz, up to 240 artists a run, starting none after 240 s.
  Order (#250): artists on a Feed list or unseen in the cache, then saved or liked, then never tried, then
  the oldest retries. A miss waits 14 days.
- `GET /api/cron/recommendations` at `0 3 * * *` (03:00 UTC): refreshes week-old listening histories (max 10 a night), fills artist pictures and colours (below), expires unseen recs >3 days,
  hard-deletes rows expired >30 days via `rpc_prune_recommendation_cache` (migration 0045),
  keeping `skip_at` permanent dismissals and seen rows whose artist the user liked, passed or
  saved (#219, so History keeps them). On a database without 0045 the RPC call fails and the job
  logs `prune skipped` and deletes no Feed rows. It also deletes `login_attempts` rows older
  than 24 hours (which is also when a new-account bucket's 24h window ends, #218), and `lastfm_cache`
  rows older than 90 days, 1000 at a time (#360; logs `[lfm-cache] pruned N rows`).
- `GET /api/cron/weekly-feed`, hourly on Wednesdays 06:00 to 23:00 UTC: regenerates every onboarded user's Feed,
  an even share per run (`shareOf`) so Last.fm and iTunes see no burst. `last_generated_at` (the build stamp, `FeedQueue.claimBuild`) is stamped first,
  so nobody gets two Feeds in a week, and anyone who generated that day is skipped. If the build failed, was cut by its time budget, or a music
  service was down (`sourceDown`), the stamp is moved to just before that Wednesday (`BuildClaim.release`), so a later hourly run tries again,
  after everyone not reached yet (#285). A build that merely found few artists is not tried again. The old queue is dropped only once at least
  `MIN_FRESH_CARDS` new artists are in, so an outage cannot empty a Feed.
  No new user starts after 150 s, and each build is stopped by 270 s from the run's start, an absolute time that includes the blocking part (#352): a blocking part still running then is given up on (the user is released, like an outage, and the build is stopped when it returns), and the colour pass starts no batch after it (one batch takes up to 13 s); the log's
  `deferred=` counts the users of the run's share it did not reach. If a Regenerate began after this build, its list is left alone.
- `GET /api/cron/weekly-playlist`, hourly 05:00 to 07:00 UTC on Thursdays (midnight to 3 am Eastern in winter,
  1 to 4 am in summer) plus 05:00 UTC daily for leftovers ([[spotify-playlist]]).
  Per user, so the whole path fits in 300 s (#349): no user starts after 120 s; a blocking build is given up on after 90 s, or at 210 s from the run's start if that comes first (and stopped when it returns: background aborted, confirms flushed); the top-up's background tiers are stopped by 210 s from the run's start; the top-up skips the colour pass (the nightly job paints); the playlist step gets 85 s (token refresh, a 45 s search that no Spotify retry may outlast, 30 s of writes). The user's `playlist_requested_at` lock stays alive while the top-up runs (the turn stamps itself every 90 s, `claimTurn(…, { stayAlive: true })`) and is stamped again before the playlist step (a failed stamp skips the user), so it is never older than `RUN_MS` (180 s) and an account delete waits for it.
- Time budgets: `lib/run-clock.ts` turns a route's `maxDuration` into absolute deadlines (`runClock(route).by(reserve)`,
  `.past(reserve)`), so each budget is a reserve before the run's end. Next reads `maxDuration` as a literal, so every
  route still writes its own; `lib/run-clock.test.ts` checks each literal against `MAX_DURATION_S`. The playlist lock's
  `RUN_MS` is playlist/send's entry there.
- Vercel Hobby allows each cron entry one run a day, so an hourly job is one `vercel.json` entry per hour.
  The last hour of each is repeated as `LAST_HOUR` in its route.

See [[api-routes]].

## Database backup — `scripts/backup-db.sh` (draft, not installed)
Meant for a home-server timer: `backup-db.sh ENV_FILE` dumps the `public` and `backup` schemas into `BACKUP_DIR`,
checks the dump can be read, then deletes its own dumps older than `KEEP_DAYS` (30), always keeping the newest 7.

## Artist pictures — `lib/feed/artist-pictures.ts`
Last.fm has no artist images, so an artist without one gets the album cover of a confirmed
preview, written to `artists.image_url` only while it is null. Two writers: the post-generation
colour pass (live queue; a build on a clock starts no batch of it after its deadline) and the last step of the 03:00 `/api/cron/recommendations` run, which
fills the stored backlog and up to 300 missing colours (none stored, or the fallback stored before #349), read from a random id onward so ones that fail every night cannot hold the front. A failed
extraction stores nothing, so a later pass or night retries it. History reads the `artists` row over the
card's older copy; Saved and artist search read it directly.

## Color extraction — `lib/colour-extraction.ts`
Server-only. Fetches artist image from an allowlisted CDN set (`i.scdn.co`,
`is[1-5]-ssl.mzstatic.com`), 8s fetch timeout, 5MB cap, `node-vibrant`
(5s parse timeout). Enforces WCAG AA contrast vs black (lightens in HSL until ≥4.5:1 or
falls back to `NO_COLOUR`, `#8b5cf6`, in `lib/color-utils.ts`). Runs in `after()` during generation, through
`fillArtistColours` in `lib/feed/artist-pictures.ts` (the one writer of `artists.image_url` and `artists.artist_color`);
`FeedQueue.paint` copies it into the user's `recommendation_cache.artist_data`. Client-safe helpers in `lib/color-utils.ts`
(`sanitizeHex`, `stringToVibrantHex`, `hexToRgba`).

## Small but load-bearing
- `lib/types.ts` → `GenreNode` (shared with `data/genres.json` and [[genre-system]]).
- `lib/errors.ts` → `apiError`, `apiUnauthorized`, `apiNotFound`, `dbError`.
- `lib/spotify-ids.ts` → `isValidSpotifyId` (base62×22), used by the saves route (track id) and
  onboarding resolve; `isValidArtistId` (internal artist id) guards the feedback, dismiss,
  saves, open, artist-tracks and seed-artist routes.

## Environment variables (observed)
`USERNAME_HMAC_SECRET`, `USERNAME_ENCRYPTION_KEY`, `SPOTIFY_GRANT_KEY`, `AUTH_SECRET`/`NEXTAUTH_SECRET`,
`LASTFM_API_KEY`, `CRON_SECRET`, `SUPABASE_*` (URL, anon, service-role), and the
origin/URL vars used by CSRF ([[auth-and-session]]). The iTunes/Apple keys are a
**single shared set** across local/preview/prod — throttling one throttles all; measure perf
by request-count, not wall-clock.

## Tests & build
`vitest` (`npm test`), `next build`, `eslint`. `npm run build` is `vitest run && next build`,
so a failing test blocks a Vercel deploy.

Anything that asserts persistence (what lands in a table, a unique/foreign key, a trigger, an RPC body, how a
database error is answered) is a database check, `*.check.ts`, run by `fv test` inside `npm run check` against the
verify stack's own local Supabase (`lib/feed-queue/check-kit.ts`). `npm test` never collects them, so it needs no
database, and it does not test persistence. The one in-memory fake,
`lib/recommendation/__fixtures__/fake-supabase.ts`, is for unit tests where tables are only input. Recorded results
(`lib/feed-queue/recorded/`) keep outcomes; a request count is asserted only where the count is the promise. Genre/cache scripts via `npx tsx` (see
[[genre-system]]).

The static design mockups moved from `public/mockups/` to `docs/archive/mockups/` on
2026-11-22 and are no longer served (there is no `public/` folder now).

- `npm run measure:bundle` (`scripts/measure-bundle.mjs`): after `npx next build`, prints each
  page route's first-load client JS (raw and gzip), the feed's `next/dynamic` layout chunks
  (from the route's `react-loadable-manifest.json`) and the 15 largest client chunks (their
  contents too if `npx next analyze --output` ran after the build).
- `npm run build:landing-sample` (`scripts/build-landing-sample.mjs`): regenerates
  `data/landing-sample.json`, the landing page's six sample artists (iTunes artwork and
  previews from the public iTunes Search API); run `npm test` after it, where
  `validateLandingSample` checks every URL is on the CSP's iTunes hosts.
