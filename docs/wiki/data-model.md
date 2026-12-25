---
title: Data Model (Supabase)
updated: 2026-12-24
related: [[auth-and-session]], [[generation-engine]], [[api-routes]]
---

# Data Model (Supabase)

Postgres on Supabase, migrations in `supabase/migrations/` (`0001`–`0048`; `0043` and `0045` applied to production 2026-11-29, `0044` on 2026-12-03, `0048` on 2026-12-20, by the owner in the Supabase SQL Editor). **All tables
have RLS enabled.** The service-role key bypasses RLS; most privileged writes go through
`createServiceClient()` (see [[auth-and-session]]).

> Artist identity is our own uuid, **`artists.id`** (Stage 2, ADR-0001). Every per-user and
> cross-user artist table keys on `artist_id` (FK → `artists.id`). The legacy
> `spotify_artist_id` columns and `artist_search_cache` were dropped in 0039; the Spotify id
> survives only as the `artists.spotify_id` attribute. See [[spotify-dependency]].

> **`0049` is written but not applied** (the owner runs it). It drops `users.market`, `last_accumulated_at`,
> `spotify_id`; `artists.apple_id`, `deezer_id`, `updated_at`; `saves.spotify_track_id`; `rpc_bump_listened_play_counts`,
> `rpc_delete_feedback_v2`; `idx_saves_user_id`, `idx_user_challenges_user_week`; and the `any_%` branch of
> `rpc_increment_challenge_progress`. Nothing reads or writes any of them.

## Core tables

### `artists` — the canonical artist roster (0036)
One row per artist; the only table holding artist metadata. Columns: `id` (uuid PK,
`gen_random_uuid()`), `spotify_id` (text, **unique**, nullable — an attribute),
`mbid` (text, **unique**, nullable — validated-MusicBrainz only, never Last.fm's),
`apple_id`, `deezer_id` (neither read nor written since #250), `name`, `name_lower` (**non-unique** — homonyms coexist; always
exactly `lower(name)`), `genres` (text[]), `popularity` (int, nullable), `image_url`,
`artist_color` (lazy-null), `mbid_attempted_at` (0038, the backfill queue),
`created_at`/`updated_at`. Indexes: btree + trigram GIN on `name_lower`; partial
`(mbid_attempted_at nulls first) WHERE spotify_id IS NULL` for the MB backfill.
RLS: authenticated read-only; all writes are service-role.

Rows enter ONLY through the doorway, `lib/artist-identity/` (`ArtistIdentity`): mint by
`spotify_id` (insert-if-absent on the unique key) or, for a bare name, reuse the stable
`name_lower` row (deterministic pick when several exist) / insert a name-only row. Metadata
writes are fill-only (never blank a richer field). Rule set: ADR-0001 decision 2.

### `users` — identity + settings
Originally Spotify-OAuth (0001), pivoted to username-HMAC (0011). Holds identity **and**
all discovery settings.

Key columns: `id` (uuid PK), `username_hash` (unique HMAC), `spotify_id` (legacy, nullable),
`spotify_authorized` (bool), `market`, plus the settings block —
`fame_level` (smallint 0–4, def 2, check-constrained; 0042), `adventurous` (bool, retired; always-on Wander farther, kept for rollback),
`preferred_music_platform` (`spotify`|`apple_music`|`youtube_music`),
`selected_genres` (text[]), encrypted `lastfm_username`/`statsfm_username`, and cooldown
timestamps (`last_generated_at`, `last_accumulated_lastfm_at`,
`last_accumulated_statsfm_at`, `onboarding_completed_at`). `lastfm_taste` / `statsfm_taste`
(jsonb, 0048): the last pull's status and the user's favourites, `StoredTaste` in `lib/history/taste.ts`. See [[settings-and-discovery]].
Retired by 0042 but kept one release for rollback (never read or written by the app):
`play_threshold` (reset to 5 for all rows), `popularity_curve`, `underground_mode`,
`deep_discovery`.

### `listened_artists` — accumulated history
Written by `lib/history/ingest.ts` (`saveListens`) from Last.fm and stats.fm. Columns:
`user_id`, `artist_id` (uuid FK, nullable until resolved), `lastfm_artist_name` (nullable;
set on name-only rows), `source` (`lastfm`|`statsfm`; legacy rows may carry
`spotify_recent`|`spotify_top`), `play_count`, `last_seen_at`, `id_resolution_attempted_at`.
Unique partial indexes on `(user_id, artist_id) WHERE artist_id IS NOT NULL` and
`(user_id, lastfm_artist_name) WHERE lastfm_artist_name IS NOT NULL AND artist_id IS NULL`
(0041). `play_count` holds the real play count when the source gives one (raised, never lowered), else 1; re-reading a source's list never raises it (#348). `rpc_bump_listened_play_counts` (0041) is no longer called.

### `recommendation_cache` — the Feed queue
Per-user scored queue, unique `(user_id, artist_id)`. Columns: `user_id`, `artist_id`, `artist_data` (jsonb),
`score`, `why` (jsonb: `sourceArtists`, `genres`, and `outsideUsual` on
far-pool picks — read back onto `CardArtist.why` by `assembleFeedCards`), `seen_at` (drives 7-day cooldown), `skip_at` (drives 30-day
cooldown / permanent dismiss), `expires_at` (hard TTL), `source`. Hot query uses a partial
index `WHERE seen_at IS NULL` on `(user_id, score DESC, expires_at DESC)`.
RPCs: `rpc_record_feedback_v2`, `rpc_clear_dismiss_v2` (uuid-keyed, 0036); `rpc_delete_feedback_v2` (0036) is no longer called: `DELETE /api/feedback/[artistId]` runs its update itself, conditionally.

Most rows do not live forever. The daily cron (`app/api/cron/recommendations/route.ts`) calls
`rpc_prune_recommendation_cache(p_cutoff)` (migration `0045`), which deletes every row whose `expires_at` is more than 30 days in the past
except: rows with `skip_at` set, and **seen** rows whose artist has a live `feedback` row
(`deleted_at` is null) or a `saves` row for that user (#219). Those stay for good, bounded by
the user's likes + passes + saves. On a database without `0045` the cron deletes nothing from this
table (it logs `prune skipped`). History
(`lib/history/query.ts`) reads its list from the seen rows of this table, so an artist that
was only seen or skipped still drops out of History once its row is deleted; one with a
verdict stays. Un-thumbing a like lets the row age out again. Stats
(`app/(app)/stats/stats-data.ts`) also counts seen rows toward Discovered, alongside
`feedback` and `saves`. Saved and the engine's liked-artist seed lookup read artist names
from `artists` by id, so the delete does not reach them.

### `explore_cache` — retired
The removed Explore page's per-rail cache (`(user_id, rail_key)`, 24h TTL). No code reads or
writes it since 2026-11-10 (#205). Migration `0044` dropped it (production, 2026-12-03), together with
`users.last_explore_generated_at` and the other retired `users` columns (`play_threshold`,
`popularity_curve`, `underground_mode`, `deep_discovery`, `adventurous`,
`flipside_playlist_id`, `spotify_authorized`). A copy of the dropped data sits in the `backup` schema until the owner removes it.

### `feedback` — thumbs signals
`(user_id, artist_id)` unique, `signal` (`thumbs_up`|`thumbs_down`), soft-delete
via `deleted_at`. Partial index `WHERE deleted_at IS NULL`.

### `saves` — bookmarked artist+track
`spotify_track_id` nullable (0002). Social/group sharing removed in 0010.

### `seed_artists` — onboarding picks
Links a user to explicitly chosen artists (`artist_id`, unique per user). Owned by one module,
`SeedPicks` (`lib/seed-picks/`: add, remove, list, count; both adding routes use it). Capped at 200 per user
by a `before insert` trigger from `0043` that locks the user row so two tabs cannot both pass the count
(`SeedPicks.add` maps its `23514` to a 400). A pick's name is the roster's (`artists.name` by `artist_id`):
`add` writes it from `artists`, and the list and the Feed build read it through the foreign key, so the
`name` column is only a copy (the name only for a pick with no `artist_id`, which the column allows). Used as cold-start seeds. Last.fm-only picks get their uuid via `/api/onboarding/resolve` (the doorway).

## Shared caches (cross-user)

| Table | Key | Holds | TTL |
|---|---|---|---|
| `artist_tracks_cache` | `artist_id` (PK, 0037) | track list (iTunes; old rows may say `spotify`) | 24h (app-enforced via `fetched_at`) |
| `lastfm_cache` | `(kind, key)` | `tag_top`, `similar`, `getInfo`, `search` Last.fm responses (`payload` is NOT NULL: an unknown `getInfo` name is stored as `false`) | 7-day positive, 12h negative; an expired row is kept for outages and deleted after 90 days by the 03:00 cron (an age limit, not a size cap) |
| `artist_external_links` | `artist_id` (PK, 0037) | resolved `apple_music_url` | 30-day |

## Feed list and Spotify playlist (0046, 0047)
`users.feed_artist_ids` is the current Feed, in order; `playlist_artist_ids` the list the playlist was made from;
`playlist_day` / `playlist_day_count` today's updates; `weekly_playlist_checked_at` when the Thursday job last found
the playlist up to date (0047).
`users` gains `flipside_playlist_id`, `weekly_playlist_opt_in`, `weekly_playlist_updated_at`,
`playlist_requested_at`. `spotify_owner_grant` (PK `client_id`) holds the Flipside account's encrypted
tokens; `spotify_track_matches` (PK `source_key`, e.g. `itunes:123`) is the shared match cache. Both are
service-role only. See [[spotify-playlist]].

## Other tables

- `login_attempts` — IP-hash rate limiting (`rpc_register_login_attempt`, 0035): the 60s
  sign-in buckets, plus one 24h new-account bucket per network (key `sha256("new:<network>")`,
  5 accounts, #218; no schema change). The daily
  cron (`/api/cron/recommendations`) deletes rows whose `window_start` is more than 24 hours old.
- `user_challenges` — weekly discovery quests, `(user_id, week_start, challenge_key)`;
  progress via `rpc_increment_challenge_progress`, called from `rpc_record_feedback` on
  thumbs-up transitions, and by `POST /api/saves` for `save_*` templates. See
  `lib/challenges/engine.ts` (11 rotating templates, picked by calendar week: `ROTATING_KEYS`
  indexed by weeks since 1970-01-05, the same for every user, with no per-user applicability
  check; [[pages-and-components]] `ChallengeStrip`).
- `groups`, `group_members`, `group_activity` — **legacy** social tables (0001), feature
  removed (0010); tables may still exist but are unused.

## Notes / gotchas

- `underground_mode` (0015) and `deep_discovery` (0022) are retired: folded into
  `fame_level` and `adventurous` by 0042 ([[settings-and-discovery]]); `adventurous` is itself retired.
- `artists.artist_color` is **lazy-null** — populated during generation, not at
  insert; UI must fall back to `#8b5cf6` ([[infra-and-ops]] color extraction).
- **Supabase Data API GRANTs**: newer tables will need explicit GRANTs before the policy
  cutover (defaults 2026-05-30, existing projects 2026-10-30). All writes currently use the
  service-role key, so this is transparent *today*.
