---
title: Generation Engine (Feed)
updated: 2026-12-24
related: [[music-providers]], [[external-apis]], [[genre-system]], [[data-model]]
---

# Generation Engine (Feed)

The Feed ("For You") pipeline. Entry point: `buildRecommendations(input)` in
`lib/recommendation/engine.ts` (the core). The Explore page (and its rails engine) was
folded into Feed and removed on 2026-11-10 (#205); its two discovery rails live on as the
far pool (step 10; always on).

## Pipeline (in order)

1. **Starting artists** (`readStart`, `lib/taste-signals/start.ts`). **Listening history first** (#242): favourites from
   `users.lastfm_taste` / `statsfm_taste` (`lib/history/taste.ts`) take up to half the seed
   slots, drawn at random with odds in proportion to their score. The score is plays in the past year
   with the last six months counted three times; the 50 best with 5+ plays are the **current** favourites.
   Artists with 100+ lifetime plays, or in the lifetime top 20 with 25+, that are not current are **old**
   favourites (score 0): known, never recommended back, and only used to start a Feed when places stay
   empty. Lifetime plays used to decide most slots, so people got artists they had stopped playing. A thumbs-down (by name key) removes a favourite, a save or a genre's
   artist from the starting artists, and so does a joint credit the passed artist leads (#313, T4). A pick that was passed on later still starts the Feed on purpose: it is listed in Settings, where it is easy to remove. Favourites also fill slots the rest leave empty. Curated
   seeds join when all of these lead to fewer than 20 artists, unresolved names included. When fewer than 5 genres are picked, the
   genres of their current favourites fill in. Favourites are never recommended back, and a card whose sources are
   all favourites carries `why.played` ("Because you play X"). Then three parallel Supabase sources:
   `seed_artists` (each pick's name read from `artists` through the foreign key, not the copy stored with it), a stable weekly sample of 10 thumbs-up and saved artists (one signal, #245; `sampleLikes`; their names
   are read from `artists` by id, not from `recommendation_cache`, whose old rows the nightly
   cron deletes), and Last.fm `tag.gettopartists` (`lastfm.tagTopArtists`) for **5 of the
   user's `selected_genres`, sampled at random per build** (#216; it was always the first
   five, so a twelve-genre user was seeded from five; still 5 tag lookups). Deduped → `seedNames[]` (10, or 15
   with 10+ genres), shared out by `shareSeedPlaces` (`seed-places.ts`, #246; Flux's split, 2026-12-20):

   | Places | History | Picked artists | Likes and saves | Chosen genres |
   |---|---|---|---|---|
   | 10, with history | 5 | 2 | 2 | 1 |
   | 10, no history | – | 5 | 4 | 1 |
   | 15, with history | 7 | 4 | 3 | 1 |
   | 15, no history | – | 8 | 6 | 1 |

   A place a group can't fill goes to picks and likes, then chosen genres, then more favourites (current, then
   old), then genres filled in from history. Someone with likes or saves but no picks or history also gets the 5
   curated artists in places still empty, so one save can't narrow the whole Feed. The genre place is only held for genres the user chose. Picked seeds are also `knownNames` (never
   recommended back), even past the cap. Each genre requests the default 20 artists (before
   #175 F15 a `.map(getTagArtistNames)` quirk passed the array index, 0..4, as the limit).
   A failed read of picked artists, the user row, liked ids or liked names throws, so the build
   fails and the old queue stays, instead of passing for a user with no picks (#249). The same holds
   for every hide-list read (listened, thumbs-down, seen, dismissed, thumbs-up, saves, and the name
   read behind them): a failed one fails the build rather than let blocked artists in (#284). The
   pass-cut read only loses a nicety and degrades with a log line. A failed far-pool genre read
   (`touchedGenres`) rejects, so that build has no far picks rather than label genres someone plays
   "Outside your usual" (#349).
2. **Soften gate** (`runWithSoftening`) — which step follows an empty run, and whether the build is an outage, is
   one pure function, `nextStep` in `build-verdict.ts` (the build verdict), over what each run counted
   (`PipelineRun.tallies`: starting artists asked/failed, names, lookups made/failed/found, picked, previews
   made/failed/confirmed, written, re-queued, write failed), "a queue to keep" and the start's genre-tag tallies. Its
   steps: done, soften, cold start, withhold, keep, outage; `BuildResult.sourceDown` is the outage verdict, and the generate
   route's 503 and the weekly job's "down" read only that. If the run returns `count=0`, retry with
   `playThreshold+5`, then fall back to `curatedArtists(start.passed)` from
   `data/cold-start-seeds.json` (the whole list is drawn, the artists the user passed on dropped, then five taken, so it stays five; only if every one was passed on do the first five of the draw stay: #313, T3; the same on a cold start, in the top-up and for the save-only start). A tier-1 *write error* (`writeFailed`) is not an
   empty pool and never softens (#175 R7). Nor does a preview-source outage
   (tier 1 kept nothing and at least half of its iTunes lookups
   failed, as opposed to answering "no tracks" (one stray error among real "no tracks"
   answers still softens); an outage is logged as `[engine] source_down` with the run's tallies): softening
   would rerun the whole pipeline into the same outage. A zero-top run aborts its own far and bleed
   resolves (an `AbortSignal` the resolver checks between names) so they stop competing
   with the next run for the Last.fm gate and the DB; a run softening drops (zero tier-1 cards) is
   aborted the same way, secondary resolve included (`PipelineRun.discard`, #352). Every run of one build shares one
   `ArtistIdentity`, so a discarded run's still-running secondary resolve can't race the next
   run into duplicate mints (#175 F-E).
3. **First-hop similarity** (`runPipeline`) — each seed →
   `lastfm.similarArtists` → **Last.fm `artist.getSimilar`** (7-day cached; one batched
   `lastfm_cache` read for all seeds, and one for the 2nd-hop names, via `lastfm.prefetch`).
   A seed whose lookup fails is asked once more, then counts as failed (logged with
   `similarFailed`); a run whose seeds all fail goes straight to the cold-start seeds (no
   play-threshold rerun of the same lookups), and reports `sourceDown`
   only when the cold-start seeds answer nothing too (#349, #352). The same when every getInfo
   of a run fails: the user's own run never reports an outage, only the cold-start run does.
   **Outage rule (#349):** while Last.fm is failing (every starting artist's lookup failed, or every genre tag failed with
   nothing else to start from: `Start.tags`), a replacing build ("replace now", "replace if full") over a queue that has cards
   (`RecommendationInput.keepQueue`, set by `buildFeed` from `FeedQueue.queueState().live`: a saved list or a live waiting row, as `load()` reads them, and a failed read counts as yes) never runs the cold start (the verdict's "withhold"), also when only some lookups failed, if failures and not filtering
   explain the empty run: nothing came back for the filters to keep out, and at least half the lookups of the stage the
   run stopped at failed. It answers
   `sourceDown` and the old queue stays (the route answers 503, the weekly job answers "down" and releases its claim).
   A lesser failure over a queue to keep (one blip, or 40% of the lookups failing while the rest were known or kept out,
   or some genre tags failing) is the verdict's "keep", when unrated cards are waiting in that queue
   (`RecommendationInput.cardsWaiting`, from `FeedQueue.queueState().waiting`: a listed card not rated or dismissed, or a live
   waiting row; a failed read counts as yes): the cold start is not run either, because the lookups that failed could
   have held the picks and a generic Feed must not replace a good queue, but it is no outage (the route answers 200
   with count 0 and `X-Feed-Kept: true`, which the Feed shows as "Couldn't reach the music source for new artists. Your
   Feed is unchanged." over the cards it has; the weekly job is done for the week). A queue of only rated cards has
   nothing to keep unchanged, so the cold start runs. So a single blip never answers 503, and a partial outage never swaps a queue for strangers.
   An empty build with no failure at all still falls back to the cold start.
   Someone with nothing queued, and every "append" build, still gets the cold-start Feed. Only a lookup that threw
   (`ResolveResult.lookupFail`) can say "Last.fm is down", and only when nothing was found and at least half the
   lookups threw: a list that was all misses, or one throw among misses, is not an outage, and a run whose top-up
   reached the pick never is; nor is any run that wrote or re-queued. A
   failed artist-row write (`mintFail`) is a database failure that fails the build. A cold start that found names but
   kept none of them is "nothing fits", not an outage.
   2nd hop (`runDeepHop`) always: Wander farther is always on, with no flag (the
   `deepDiscovery` / `adventurous` inputs are gone from `RecommendationInput`; the route does
   not read `users.adventurous`, and `deep_discovery` is retired).
   The **far-pool fetch** (`startFarFetch` → `far-picks.ts`) is started
   once per build right after seed gathering, so it overlaps the first hop; see step 10.
4. **Round-robin ordering** (`buildRoundRobinNames`, `tailFirst=true`) — interleave
   candidates across seeds, lowest-match-first, so no mainstream seed floods the blocking
   slots.
5. **Pool split** (`splitResolvePools`) — first **36** names = blocking pool, next **54** =
   secondary. The secondary resolve starts only once the run has a non-empty pick (after
   step 9), so it never competes with the primary resolve for the Last.fm gate and a
   zero-top run never pays for it; its confirm/write runs in `after()`. A full pick (20)
   resolves it at the resolver defaults (background only); a **short** pick needs it sooner, so
   it gets the blocking tuning (6 workers, no spacing). Only a pick under the first batch (5)
   awaits it on the blocking path for the backfill. These caps
   (`resolve-pools.ts`) are the primary latency knob.
6. **Resolve** (`PlayableCandidates.resolve`, `playable-candidates.ts`) — the doorway
   (`ArtistIdentity`: name-cache → Last.fm `artist.getInfo` lookup → mint), keyed by the
   input name. Concurrency 6 and **no per-worker spacing** for the blocking pool, the bleed
   and the far pool (the Last.fm gate — 12 in flight, 20/s, 200 burst — is the one pacing
   control; the old 125 ms spacing cost ~1.3 s per cold build). The full-pick secondary
   resolve runs on 2 workers, also without spacing, so it leaves the gate to the blocking
   resolves (a short pick gives it the blocking tuning). Before the workers start, one
   batched `lastfm_cache` read covers every miss's getInfo (`lastfm.prefetch`). The resolved artist carries
   its roster row's `spotify_id` and (when set) popularity — a name landing on a homonym's
   Spotify row keeps its `spotify_id` and scores on the row's popularity (#175 F-F).
7. **Filter** (the `keep` gate, before rehydrate/confirm) — `loadGate`
   (`lib/taste-signals/gate.ts`, one gate for all pools: favourites and picks, also by other spelling;
   the starting artists, in the far and adjacent pools; thumbs-down, listened over `FEED_PLAY_THRESHOLD` (fixed at **5** since
   #205; `users.play_threshold` is retired) by id or name key — `play_count` is the
   source's real play count since #215 (Last.fm playcount / stats.fm streams; see
   [[external-apis]]), so one sync is enough to hide a well-played artist — thumbs-up
   or saved — Feed only, they never come back (D1, #175 F-B) — and the 7-day seen /
   dismissed cooldown), popularity>50 at fame level 0 ("Underground only").
   A thumbs-down, like, save or dismiss also applies by name key, so it holds when the
   roster has several rows for one artist (#168); the passive 7-day seen cooldown is by id only.
   Listened artists match by name too (the row's `lastfm_artist_name` or the embedded roster
   name), and a joint credit ("Jorge Rivera-Herrans & Cast of EPIC") takes the verdict of its
   lead artist (`leadArtistName`, #290; a one-word lead before "&" / "," is not read as a
   credit, so "Earth, Wind & Fire" survives). One rule differs by pool (#313, T16): a joint
   credit led by a starting artist passes among similar artists only. A pick is known by its name
   key (other spelling, joint credit) in every pool. A favourite left out because a passed artist leads it
   ("Pa Ss, Guest" for a passed "Pa Ss") is hidden as passed under any spelling, also at few plays (#313, T18).
   Cards already queued are not re-checked.
   Exclusions start loading before the seed gather: every exclusion read (listened,
   thumbs-down, cooldown seen/skipped, thumbs-up, saves) runs once per build
   (`readTasteSignals`) and is shared by every soften run; the gather reuses the same
   thumbs-up, thumbs-down and saves reads.
   Then **rehydrate** from `artist_tracks_cache` via `PreviewStore`.
8. **Score** (`makeScorer` / `tierMultiplier` in `score.ts`) —
   `k^popularity × 0.8 + seedRelevance × 0.2 − adventurousPenalty` (0.08 for every candidate
   with popularity > 50), where `k` comes from
   `users.fame_level` via `fameToEngine` (`lib/settings/fame.ts`). One scorer ranks the primary
   pool, the backfill reserve and the secondary pass. See [[settings-and-discovery]].
   **"Less like this"** (`lib/taste-signals/pass-cut.ts`, #247) then lowers the score of artists on the Last.fm similar
   list of someone the user passed on: 30% for one such artist, 50% for two, 65% for three or more.
   It also applies to the far and adjacent picks (step 10). Genre plays no part, and nothing is blocked:
   with few other candidates, similar artists still show. A pass counts fully for 30 days, half until
   day 90, then not at all; its date is `recommendation_cache.seen_at` (`feedback.created_at` keeps the
   first verdict's date, so it is only used when there is no such row). The cut is halved for an artist also similar to a liked or saved one (#313, T2; a save is dated by
   `seen_at` like a like, else by its own `created_at`; an artist both liked and saved takes the newer
   date; a saved artist passed on later is a pass, and so is a liked or saved one that is another spelling of a
   passed artist or a credit one leads, T17: names of the 30 newest likes and saves are read, passed ones known from the start). Only the 20 newest
   passes and the 10 newest likes and saves together are looked up, through the 7-day `lastfm_cache`; without passes nothing is
   read. The lookups start after the similarity hops; a list slower than 1.5 s is left out of that build. Undoing a pass takes effect in the next build;
   queued cards keep their score. Dismiss (`skip`) has no such effect.
9. **Greedy diversity** (`greedyPickTop`) — top 40 → pick 20 with soft per-genre (10%) and
   per-seed (8%) penalties.
10. **Exploration budget** (`lib/recommendation/outside-picks.ts`: `startOutsidePicks` owns both pools, their budgets
    and timings, the slots, the 25% cap and the late leftovers; `pick` merges, `late` gives step 15 its tries) — replace
    the lowest-scored picks past the top few:
    - **Always on, one mode:** 10 slots (5 for a user with history favourites, #242) from position 3, filled from the **far pool** first,
      adjacent bleed covering any shortfall. A base of 6 has places for 3 only (the merge replaces items past the first three);
      the artists with no place are replacements for planned cards that have no preview (step 15), as are those past the slots and those the 25% cap swaps out. The far pool (`lib/recommendation/far-picks.ts`)
      is the retired Explore page's Uncharted Territory + Curveballs logic, ported into Feed: 4 anchors the
      user hasn't touched (selected genres / listened genres via `artists`) and 4 leaves
      sampled across the genre tree minus the top-2 listened anchors, mid-list (positions
      10+) of each tag, round-robined and capped at 30 names. **Max 8 Last.fm
      `tag.gettopartists` lookups** (+ ≤30 `getInfo` for resolve misses); Curveballs sampled
      34–60 tags. Far names resolve through the same `PlayableCandidates` gate (exclusions +
      underground cap) **in parallel with the primary resolve**, so the pick only waits if the
      far path is slower than the whole primary path, and then for at most
      `FAR_WAIT_BUDGET_MS` (1500 ms; tier 1 usually does not wait with it, step 12); past that the run's bleed is adjacent-only and
      `[gen-timing]` logs `farTimeout=1`. Far picks carry
      `source: 'far_pool'` and `why.outsideUsual = <genre label>` (the card's "Outside your
      usual: <genre>"); adjacent bleed never does. `why` is stored verbatim in
      `recommendation_cache.why` and lifted onto `CardArtist.why.outsideUsual` by
      `assembleFeedCards`. The far and adjacent fetches run concurrently.
    The adjacent bleed's tag fetch + resolve (`fetchAdjacentPool`: adjacent tags of **every**
    selected genre (#216, was the first five), shuffled, 10 fetched) starts alongside step 6
    (skipping only the primary pool's names — not the secondary/round-robin tail, which may
    never reach the feed) and is handed in as
    `adjacentPool`. It is read only when the far pool leaves slots open, and the far and
    adjacent waits together stay within `FAR_WAIT_BUDGET_MS` of the bleed-step start; past
    that the run gets no adjacent bleed and `[gen-timing]` logs `bleedTimeout=1`.
    Both pools skip the user's picked and capped seeds, like the main pool (step 7).
    Each pick's **stored score is capped at the score of the base item it replaces**,
    strictly below the row before it and never above the protected top picks (picks keep
    their own order): the feed lists unseen rows by score, so the merge positions must
    survive that sort — an uncapped bleed pick (fixed relevance + bonus) would display
    above the top relevance picks, and one shared cap would stack every pick in one block.
11. **Hard cluster cap** (`applyClusterCap`, `cluster-cap.ts`, called by `OutsidePicks.pick`) — no genre > **25%** of the
    20-item feed. Runs **after** the bleed merge, since bleed picks often share an adjacent
    tag. See [[genre-system]].
12. **Confirm previews — Tier 1** (`PlayableCandidates.confirm` → `confirmToTarget` /
    `confirm-previews.ts`) — the first 5 artists (one round of the 5-wide iTunes gate), returning as soon as
    **3** are playable. Lookups still running are picked up by Tier 2 (confirms are memoised per
    build). When an outside pool is late, a pick of 9 or more does not wait for step 10 to show its first cards (#163): the merge and the 25% cap never move its
    first three (at 9 cards the cap allows 3 of a genre), so those are confirmed while the outside pools finish. If all
    three play before the pools are in, they are the first batch, and step 10 ends in the background with the same wait
    budget, so the final 20, their scores and the lookups are the same. The order on screen can differ: the first group is 3 cards
    instead of up to 5, the rest is added below it, and shown cards never move. The `[engine] tier1` line says `early=1` when a build took this path. `[gen-timing]`, written before the pick ends, then has no
    `farWait=`, `farTimeout=` or `bleedTimeout=`, and `far=` and `bleed=` are missing too when those pools were still running.
    In every build `firstBatch=` and `preview=` include the wait for the pools. If one has no preview, tier 1 waits for step 10 as before. Each: rehydrated cache → **iTunes**
    `search?entity=song` (Deezer when iTunes has nothing; no Spotify, removed 2026-11-23). Artists with no
    playable preview are **dropped**. Every live outcome is collected for persistence.
13. **Write Tier 1** (`QueueWriter.write`, `lib/feed-queue/writer.ts`) — write ≤5 rows to `recommendation_cache` (re-checks
    cooldown fresh from the DB as a safety net; a failed read writes nothing). New artists:
    one upsert with no `seen_at`/`skip_at` (DB defaults) and `created_at` stamped from the
    app clock, the same clock as the rewrites, because replace mode (below) deletes the rows
    older than its build. Existing rows: a
    conditional UPDATE per row that lands only if the row still has the `seen_at` we read and
    no `skip_at` (#175 R4), so a dismiss / thumbs-down / save racing the write is never undone.
    Rewrites get `created_at: now` so the nightly 3-day unseen expiry doesn't drop them again
    (#175 F-C). An artist the user only scrolled past (seen > 7 days ago, no feedback, save or
    `skip_at`) **resurfaces** with `seen_at: null` (owner decision D1, #175 F26). The feed
    query also skips any `skip_at` row (defense in depth). The returned count is rows **new
    to the feed** (inserts + resurfaced): an already-queued unseen row is still re-written
    (F-C) but not counted. A run that only re-queued rows (`tallies.requeued > 0`) is
    still **done**: it returns `count: 0` (and `requeued` on the `BuildResult`) without
    softening, so a quick regenerate never widens the filters on an established feed. The
    underground cap holds in every soften run, cold-start included (it no longer lifts it).
14. **Return fast** — the result carries `count`, `pending`, one `finish()` continuation,
    and `metrics`.
15. **Background** (`finish()` via `after()`) — confirm the rest of the primary pool
    (Tier 2, up to 20 in all) then the secondary pool (≤20), writing each batch. Then the **reserve** (#302),
    only if the Feed is still under 20 (rows written plus rows only re-queued): it **replaces** far and adjacent
    cards that were planned and did not land (no preview). "Planned" is the far and adjacent picks step 10 placed in the top
    (after the 25% cap swap); at most planned minus landed are asked for, so a build where every preview works
    writes what it always did, and the slots (10, or 5 with history favourites) are never exceeded. A thin account
    is not filled up. The replacements are the far and adjacent artists that found no place: past the slots, a short
    base's surplus, a base of three or fewer, those the cap swapped out. Those written by another tier are left out;
    genres at the 25% cap come last, counted as the reserve takes each card; late cards score below every
    card the build wrote, best first, and keep their far label. The far pool is read with no wait, so one that missed
    step 10's wait is used if it has arrived. The weekly Feed refresh and the weekly playlist build run this step
    too (same `buildRecommendations`). A wider rule (fill any short Feed up to the slots) was left out, awaiting the owner's decision. Then flush every soften
    run's confirm outcomes to `artist_tracks_cache` (even if the secondary pass threw).

**One Feed build entry** (`buildFeed(supabase, user, mode)` in `lib/recommendation/refresh-feed.ts`): every caller
(Generate, the weekly Feed job, the weekly playlist's top-up) builds through it, so the play threshold, fame setting
and order live in one place. Its `finish()` runs the background tiers, then the replacement settles, then the colour
pass. Modes: `"append"`, `"replace now"` (Regenerate: set aside before the background tiers) and `"replace if full"`
(the weekly Feed job: replaced once the whole build is in; a failed background half stops there). What each mode does to
the queue is `FeedQueue.replacing(mode, since, wrote)`: it sets the old queue aside, settles or restores it, keeps the
"another build began since" guard, and says whether it replaced (`FeedBuild.replaced`, the route's `X-Feed-Replaced`).

**Replace mode** (`POST /api/recommendations/generate?replace=true`, the Feed's Regenerate, `"replace now"`):
the old queue goes only after `buildRecommendations` returns, and only if the
build wrote or re-queued something (`count > 0` or `requeued > 0`). It expires (never
deletes, so a card still open on a screen can be rated) the user's rows with no `seen_at`, no
`skip_at` and a `created_at` before the build started; every row the build wrote carries a later
`created_at`. A failed or empty build leaves the queue intact, and a build that ends with under
`MIN_FRESH_CARDS` (5) puts the old queue back (`settle`). When the first part wrote nothing but the background tiers
did, `finish()` sets the old queue aside then and settles the same way (the replacement's `settle`), so a reload does
not bring the old cards back; not if another build began meanwhile. A Regenerate whose first part returns later than
30 s before maxDuration (`buildFeed`'s `settleBy`) appends instead and keeps the old queue: a run killed at maxDuration
between the set-aside and its settle would leave the old queue set aside with nothing to restore it. See
`FeedQueue.replacing` in `lib/feed-queue`.

## Key modules (`lib/recommendation/`)

| Module | Purpose |
|---|---|
| `engine.ts` | the orchestrator above (fan-out, scoring, bleed, tiers, `finish()`) |
| `build-verdict.ts` | the build verdict: `nextStep(runs' tallies, { keepQueue, tags })` → done / soften / cold start / withhold / keep / outage, `isOutage`, and `weeklyOutcome` (the weekly job's fresh / thin / down). Pure; tested as a pure function |
| `lib/taste-signals/` | `readTasteSignals`: all a build reads about a person (start, gate, pass cut, genres played), with the hide lists, picks and favourites read once and shared by its soften runs. One object per build, never kept longer (#288). `start.ts`, `gate.ts` and `pass-cut.ts` are its parts; the far pool's genres-played read sits in `index.ts`. |
| `lib/taste-signals/start.ts` | `readStart`: the starting artists of a build, with all picks, favourites and genres; `curatedArtists(passed)`: five for someone with too little to start from, without the passed ones (refilled from the rest of the draw) |
| `playable-candidates.ts` | the shared name → confirmed-playable pipeline (resolve, `keep` gate, rehydrate, confirm, flush) used by Feed tiers/backfill/bleed and the far pool; `livePlayablePorts(token)` wires Last.fm getInfo, iTunes, Spotify top-tracks |
| `lib/taste-signals/gate.ts` | the one "never show this artist" policy: `loadGate(supabase, userId, { playThreshold, starting, picks, favourites })` gives `(artist, pool) => reason or null`. Every read is keyset-paged on `id` (`readAllRows` in `lib/supabase/list-read.ts`, #175 R8); any failed read, a mid-read page error included, fails the build |
| `lib/feed-queue/` | `FeedQueue`: one module for every read and write of the Feed queue and list (#288), and of the build stamp (`claimBuild`, `loadWhole`) and "changed since" (`changedSince`). The only code that touches them, apart from `rpc_record_feedback_v2` and the manual script `scripts/backfill-artist-genres.ts`. ESLint refuses the table's name anywhere else in the app |
| `lib/taste-signals/pass-cut.ts` | `loadPassCut`: artist name → score cut for resembling passed artists (#247); `withCut`/`withoutCut` for scoring |
| `preview-store.ts` | `PreviewStore`: the ONLY code touching `artist_tracks_cache` — confirm read (`rehydrate`), display read, outcome collector, tracks-route read/refresh/write; one 24h TTL; poisoning guard on tracks-route writes (collector writes satisfy it by construction, #175 E4a) |
| `resolve-candidates.ts` | name → Artist resolver (cache → Last.fm `getInfo` resolve; Spotify-free since #157); no retry or delay of its own, the Last.fm gate paces it |
| `resolve-pools.ts` | blocking (36) / secondary (54) split; latency knobs |
| `confirm-previews.ts` | iTunes playability confirm |
| `outside-picks.ts` | `startOutsidePicks`: the far and adjacent pools as one module (fetch, gate via the caller's resolve, score, merge, 25% cap, wait budgets, timings, the #242 10/5 rule); `pick(base, pool, passCut)` for tier 1, `late(...)` for the reserve (#302) |
| `cluster-cap.ts` | 25% per-genre diversity cap |
| `score.ts` | the pure scoring: `tierMultiplier` (`k^popularity`), `makeScorer` (one build's scorer: tier + relevance, underground, pass cut, `played` label), `bleedScore` (far and adjacent picks) |
| `window.ts` | weekly-stable seeds: `cacheWindowSeed`, `seededShuffle`, `sampleLikes`; and the plain `shuffle` |
| `far-picks.ts` | the always-on far pool: outside-anchor + leftfield tag pickers, `fetchFarNames` (≤8 tag lookups); its genres played come from `TasteSignals.touchedGenres()` |
| `gen-timing.ts` (+ `lib/metrics/api-call-counter.ts`) | instrumentation (`[gen-timing]` logs; `far=` far fetch wall-clock (so far, on a timeout) and `farWait=` bleed-step start until the far pool was ready or the wait budget ran out (`farTimeout=1`); `bleedTimeout=1` when the adjacent pool missed the same budget) |

Outside this folder: Last.fm calls go through `lib/lastfm` (one adapter), name → uuid
through `lib/artist-identity` (with `lastfm-lookup.ts` = `lastfmResolve`,
`mergeEnrichment`), previews through `lib/music-provider/{itunes,deezer}.ts`. See
[[music-providers]].

## Important truths

- **The far pool ignores selected genres on purpose** (#216): `outsideTags` uses them only
  to pick anchors the user has NOT chosen, and `leftfieldTags` samples the whole tree minus
  the top-2 listened anchors. It is the "outside your usual" half of the batch.
- **Last.fm is the graph engine.** Similarity, tags, getInfo and search all go through the
  one adapter `lib/lastfm` ([[music-providers]]).
- **Genres + popularity come from Last.fm.** The getInfo lookup (`lastfmResolve`) carries both,
  so there is no separate enrichment call; scoring depends on it ([[spotify-dependency]]).
- **iTunes is the primary preview source**, Deezer the fallback ([[music-providers]]). There is no Spotify preview.
- **Preview cache tri-state** (`artist_tracks_cache`, owned by `PreviewStore`): no row =
  unknown; `[]` = confirmed-empty negative (honored 24h by confirm reads); `[..]` =
  playable (no TTL: nothing refreshes a stored playable row. The tracks route could, but no
  page called it, and it is gone, #288 P-2; whether to refresh is #327 P2). An iTunes
  *failure* never writes a negative.
- **Doorway fill-only write** (`ArtistIdentity.write`): popularity 0 counts as empty (#175
  R2); it reuses the row `ensure()` landed on instead of a second SELECT per resolved miss
  (one serial round-trip saved per miss on the blocking path).
- **Two-phase write:** the HTTP `count` reflects only Tier-1 (3 to 5). Callers must run
  `finish()` in `after()`.

## Gotchas worth knowing

- **Cost bench:** `BENCH=1 npx vitest run lib/recommendation/engine.bench` drives a whole
  build with the real Last.fm adapter (cache + gate) over fake calls at measured speeds
  (Last.fm 160 ms, iTunes 600 ms, 30 ms per DB query), and prints live calls / DB round trips / tier-1 wall-clock per scenario. Most
  remaining DB round trips on a cold build are the doorway's per-miss by-name SELECT +
  INSERT; batching them needs a unique index on name-only `artists` rows (D2, #168).
  The same file's "request guard" test always runs (npm run check): one cold build on a virtual clock, with ceilings on
  request counts per outside service and on when each kind first starts (hide-list reads before Last.fm, far pool not awaited), so a
  change that adds a call or a serial await fails. Lower a ceiling when a build gets cheaper on purpose.

- `FIRST_BATCH_TARGET = 5` and `FIRST_BATCH_ENOUGH = 3` are hardcoded; not per-user settable.
- **Last.fm outage:** expired `lastfm_cache` rows are used while its calls fail. If even the curated
  cold-start seeds have no similar artists, `sourceDown` is set and the route answers 503. During an outage a
  replacing build never swaps an existing queue for a cold-start Feed (see the outage rule at step 3); someone with
  nothing queued still gets one built from the cache. A 403 logs
  Last.fm's own reason once per process (`[lfm] refused ... error=10` is an invalid key).
- `chain-walker.ts` (speculative multi-hop BFS) was deleted 2026-07-11 — it had zero callers.
- Wander farther is no longer toggleable. No setting clears the unseen queue: `fameLevel`
  and `selectedGenres` are read at the start of the next build (#294).
- Genre tags are slugs of the genre's name (`dutch-black-metal`, `r-b` for "r&b",
  `lo-fi-indie`) and may return 0 from Last.fm; `lastfm.tagTopArtists` retries once under the
  genre's real name (`lib/lastfm/tag-name.ts`: a leaf's picker label — "r&b", "lo-fi indie" —
  else hyphens as spaces; #216, before it "r-b" was retried as "r b") — a second sequential
  call; this was
  the old Explore leftfield-rail latency cause, and why the far pool caps tag lookups at 8.
