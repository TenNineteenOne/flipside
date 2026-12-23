# CONTEXT — flipside glossary

> A glossary of the domain language, not a spec. Implementation decisions live in
> `docs/adr/`; architecture lives in `docs/wiki/`.

## Artist identity (Stage 2, surrogate-UUID migration)

- **Artist identity** — the *internal* UUID we mint and own (`artists.id`). This is the
  artist's canonical name tag everywhere in the app going forward. Prior to Stage 2 the
  identity was the Spotify ID; Stage 2 demotes that.
- **Spotify ID** (a.k.a. `spotify_id`) — an *external attribute* of an artist (one address
  in their contact card), no longer the identity. Stored on the artist record; used only
  to talk to the Spotify API. May be null for artists we know only via Last.fm/MusicBrainz.
- **`artists`** — the single canonical artist record (the official roster). As of the
  fold decision, this is the **one** table holding artist metadata;
  `artist_search_cache` was folded into it and dropped (0039). One table = no drift.
- **External link** — any non-identity provider id we keep for an artist
  (`spotify_id`, `mbid`).
- **The doorway (resolve step)** — the single moment an artist enters our world as a
  *name string* (from Last.fm `getSimilar`/tags, history sync, onboarding, or the seed script)
  and must be translated to an internal UUID: match an existing roster row or mint a new one.
  It is ONE module, `lib/artist-identity/` (`ArtistIdentity`), which owns the ambiguity rule,
  race-safe mint, and the fill-only metadata write; the external lookup (Last.fm getInfo,
  MusicBrainz url-rels, Spotify search in the seed script) is an adapter the caller passes in.
  Everywhere *else* in the app, lookups are by UUID. Collisions only exist at the doorway.
- **Same-name rule** (ADR-0001 decision 2) — different Spotify IDs / validated mbids never share
  a row; a bare name (no ID evidence) reuses the one stable row (deterministic pick when several
  exist). Splitting conflated homonyms is future work (#168).
- **Name-cache** — the `name_lower → artist` read at the doorway (`ArtistIdentity.batchRead`):
  a name with exactly one row is served without a lookup. Since resolution moved off Spotify
  (#157) it is the *primary dedup mechanism*, not just an optimization, because Spotify-free
  mints often have no `spotify_id`.
- **Artist-name key** — `artistNameKey()`: the one in-code "same artist name?" comparison
  (listened filter, Last.fm/MusicBrainz result matching). Unicode-aware (NFKC, case-folded,
  punctuation dropped, letters of every script kept). Distinct from **`name_lower`**
  (`artistNameDbKey()`), the stored column, which is always exactly `name.toLowerCase()`.
- **mbid as hint, not authority** — a `mbid` from Last.fm is treated as an unverified hint
  (Last.fm conflates same-name artists, so its mbid is wrong precisely on collisions). The
  canonical `mbid` is populated only by the validated MusicBrainz backfill worker, which reuses
  a row's existing `mbid` rather than re-searching by name (a homonym could replace it).
- **`artist_tracks_cache`** — the cross-user track cache (top tracks + previews), keyed by
  `artist_id` post-0036. Deliberately a *separate table*, NOT a column on `artists`: tracks are a
  volatile, TTL'd, lazily-populated cache, whereas `artists` is the stable, hot identity row.
  Principle: **co-locate by lifecycle, not by entity — identity is forever, caches are disposable;
  never weld a disposable cache onto a forever row.** (Why the fold absorbed `artist_search_cache`
  — a metadata *duplicate* of `artists` — but never `artist_tracks_cache`, a distinct concern.)
  Owned by ONE module, `PreviewStore` (`lib/recommendation/preview-store.ts`): no row = unknown,
  `[]` = confirmed-empty negative (counts for 24h), `[..]` = playable (kept for good); written only
  by the confirm step, for generation and the nightly warm-up; the warm-up's writes pass the name/id
  poisoning guard.

## The Feed (#288)

- **Feed queue**: the artists chosen for one user, with their state (`recommendation_cache`, one row per user and
  artist). A row is *waiting* (unseen, not expired: "live"), *expired*, *met* (rated or saved) or *dismissed*.
  Owned by ONE module, `FeedQueue` (`lib/feed-queue/`); ESLint refuses the table's name as a plain string elsewhere in the app.
- **Feed list**: the up to 20 artists on the current Feed, in order: a selection from the queue
  (`users.feed_artist_ids`). A rated artist keeps its place, and so does one that expired.
- **Reserve**: the waiting artists that are not on the Feed list. The list fills up from here.
- **Build stamp**: when the last build began (`users.last_generated_at`). Owned by `FeedQueue`: `claimBuild` (the
  Regenerate cooldown and the weekly job), `release` (the weekly job's retry), `loadWhole` (waits while a build may still
  be adding). "Has the Feed changed since list X" (the playlist) is `listChangedSince`: the weekly job asks
  `FeedQueue.changedSince` for many users; `getPlaylistState` reads `feed_artist_ids` with its own users row (one round trip).
- **Set aside**: waiting rows a replacement (Regenerate, the weekly job) took off the Feed by expiring them. A card
  still open on a screen can be rated, and until the build settles the rows can be restored if it came out too thin.

## Taste signals (#288)

- **Taste signals**: what tells the app what someone likes or already knows. A Feed build reads them through `readTasteSignals` (`lib/taste-signals/`), once per build.
- **Pick**: an artist chosen in onboarding or Settings (`seed_artists`). Owned by `SeedPicks` (`lib/seed-picks/`); its name is the roster's.
- **Like**: a thumbs-up or a save.
- **Pass**: "Less like this" (a thumbs-down). **Dismiss**: hidden for good, neither positive nor negative.
- **Signal** (`Signal`, `lib/signal.ts`): a verdict as the Feed posts and holds it: `thumbs_up` Like, `thumbs_down` Pass,
  `skip` Dismiss. A History row's state (`HistorySignal`) reuses the strings differently: `skip` there is *Unrated*
  (seen, no verdict) and a Dismiss is `dismissed`.
- **Favourite**: an artist their listening history says they like, *current* (played this year) or *old*.
- **Known**: played more than the threshold (5, or 10 once a build softens), a favourite, or a pick. Never recommended.
- **Starting artist**: one a build asks Last.fm about first.
