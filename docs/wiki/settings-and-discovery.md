---
title: Settings & Discovery Tuning
updated: 2026-12-21
related: [[generation-engine]], [[data-model]], [[genre-system]], [[pages-and-components]]
---

# Settings & Discovery Tuning

User discovery preferences live as columns on the `users` row (see [[data-model]]), edited
via `PATCH /api/settings` (`lib/settings/patch-settings.ts` — the only client writer, with
typed keys, abort support and `SettingsSaveError`). Nothing regenerates on save, and no setting
touches the Feed queue or the saved list. Genres (`selectedGenres`) and "How famous?" (`fameLevel`)
shape the next build, whichever it is: Regenerate, the automatic top-up or the Wednesday Feed. Each
reads them from the `users` row when it starts (Flux, 2026-12-21, #294; until then a genre change
deleted the waiting cards). So cards picked under the old genres stay until they are rated or replaced,
and the reserve is used up before a top-up runs. A build the Feed starts (`createFeedGeneration.requestMore`) first waits, at most 5 s, for a save of genres, How famous? or seed artists still on its way (`settingsSaved`, #318), so a pick made just before it counts. The slider saves only when its value differs from the
last saved one. Opening Settings saves nothing (#285): a chosen genre that a rebuilt genre tree no longer has
is left out of the picker and its count, and leaves `selected_genres` with the next genre change.

## The settings

| Setting | Column | Type / default | Effect |
|---|---|---|---|
| How famous? | `fame_level` | smallint 0–4, def 2 | `fameToEngine` (`lib/settings/fame.ts`) → curve `k` 0.90 / 0.92 / 0.95 / 0.97 / 0.99; stop 0 also applies the hard `popularity > 50` drop (`UNDERGROUND_MAX_POPULARITY`) |
| Preferred platform | `preferred_music_platform` | text, def `spotify` | which "Open in" link the UI shows |

Stops (labels exported as `FAME_LEVELS`): 0 Underground only · 1 Mostly niche · 2 Balanced ·
3 Mostly popular · 4 Anything goes.

**Wander farther retired**: no longer a setting. It is always on (the engine has no flag for it: `deepDiscovery` / `adventurous` are gone from its input, and the generate route never reads `users.adventurous`; column kept for rollback, like
`play_threshold`). The Settings switch ("How close to your taste?"), `useAdventurousMode`, the
shell's violet line and the rainbow Load more were removed; `PATCH /api/settings` rejects `adventurous`
with a 400 (`"adventurous is no longer a setting"`). See [[generation-engine]].

**Retired by #205** (migration 0042; columns kept one release for rollback, never read):
`play_threshold` (now the fixed engine constant `FEED_PLAY_THRESHOLD = 5`; every row was
reset to 5), `popularity_curve` and `underground_mode` (backfilled into `fame_level`:
underground → 0, else the nearest curve stop, 0.90/0.91 → 1), `deep_discovery` (folded into
`adventurous = adventurous OR deep_discovery`). `PATCH /api/settings` rejects a patch carrying
`playThreshold`, `popularityCurve`, `undergroundMode`, `deepDiscovery` or `adventurous` with a 400
(`"<key> is no longer a setting"`); `fameLevel` must be an integer 0–4. The Settings server component passes `initialFameLevel`.

## How the curve shapes results
`tierMultiplier(popularity, k) = k^popularity`. Lower `k` punishes popular artists harder
(niche); `k→1.0` flattens toward mainstream. Combined with seed relevance:
`score = k^popularity × 0.8 + seedRelevance × 0.2 − adventurousPenalty`. See
[[generation-engine]]. The feed read path (`FeedQueue.load`) re-applies the
stop-0 cap from the *current* `fame_level`, so moving the slider is honored on first paint.

Connected sources show the last good pull (artists, date) and why the latest one failed. Blur (or Enter, which blurs the field) saves a Last.fm / stats.fm username when it differs from the last
value the server **accepted**; the "connected · @name" status and Sync use that saved
value, never an unsaved or rejected draft. Genre pickers (onboarding + Settings) cap at
50 (`MAX_SELECTED_GENRES`), matching `PATCH /api/settings`, which rejects the whole patch
above that.
