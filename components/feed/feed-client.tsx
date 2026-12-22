"use client"

import { Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { FeedShortcuts } from "@/components/feed/feed-shortcuts"
import { FeedSkeleton } from "@/components/feed/feed-skeleton"
import { ChallengeSkeleton, ChallengeSlot, type ChallengePayload } from "@/components/feed/challenge-strip"
import { OpenPlaylist, PlaylistStrip } from "@/components/feed/playlist-strip"
import { usePlaylist } from "@/lib/hooks/use-playlist"
import type { PlaylistState } from "@/lib/playlist/state"
import { useShellBadge } from "@/components/shell/shell-context"
import type { MusicPlatform } from "@/lib/music-links"
import { firstUndecided } from "@/lib/feed/triage-queue"
import { DESKTOP_QUERY, TABLET_QUERY } from "@/lib/breakpoints"
import { isPlayable, useFeedFill } from "@/lib/hooks/use-feed-fill"
import { localDay, readRegenSkip, RegenerateDialog, regenPlan, writeRegenSkip, type PlaylistChoice, type RegenChoice } from "@/components/feed/regenerate-dialog"
import { useFeedGeneration } from "@/lib/hooks/use-feed-generation"
import { useFeedTriage } from "@/lib/hooks/use-feed-triage"
import type { CardArtist } from "@/lib/cards/card-artist"
import { NO_NEW_ARTISTS, type GenerateResult } from "@/lib/client/feed-generation"
import type { FeedLayout } from "@/lib/feed/layout-guess"
import { FEED_LOW, FEED_SIZE } from "@/lib/feed/list"

// Each layout is its own chunk, so a device downloads only the one it shows (the Snap
// layout also brings the swipe code). The layout the server rendered has its chunk
// preloaded by the page; switching to another (a wrong guess, a resize) shows the
// skeleton while that chunk loads. Once the first layout is up, the other two are
// fetched when the browser is idle (FeedClient), so a later switch needs no network.
// A chunk that still fails to load (offline, or gone after a new deploy) is tried again
// every few seconds while the skeleton stays, instead of the feed turning into the error page.
const RETRY_MS = 4000
function retry<T>(load: () => Promise<T>): Promise<T> {
  return load().catch(() => new Promise<T>((resolve) => setTimeout(() => resolve(retry(load)), RETRY_MS)))
}
// The loaders are kept for preloading. The import() must stay inside each dynamic() call: Next
// compiles it there as the layout's own chunk (and preloads it when server-rendered); a plain
// import() elsewhere would fetch a separate copy.
const loaders: (() => Promise<unknown>)[] = []
const keep = <T,>(load: () => Promise<T>) => (loaders.push(load), load)
const FeedDesktop = dynamic(keep(() => retry(() => import("@/components/feed/feed-desktop")).then((m) => m.FeedDesktop)), { loading: FeedSkeleton })
const FeedTablet = dynamic(keep(() => retry(() => import("@/components/feed/feed-tablet")).then((m) => m.FeedTablet)), { loading: FeedSkeleton })
const FeedSnap = dynamic(keep(() => retry(() => import("@/components/feed/feed-snap")).then((m) => m.FeedSnap)), { loading: FeedSkeleton })
/** Load every layout chunk now (the one on screen costs nothing), so a later layout switch needs no network. */
const preloadLayouts = () => loaders.forEach((load) => void load())

interface FeedClientProps {
  recommendations: CardArtist[]
  /** The Feed's list is not full yet, so a build may still be adding artists to it. */
  filling?: boolean
  /** Which of `recommendations` are already saved (read once at mount). */
  initialSavedIds?: string[]
  musicPlatform: MusicPlatform
  /** The server's guess (lib/feed/layout-guess) for the first render; matchMedia takes over after hydration. */
  initialLayout?: FeedLayout
  /** The weekly challenge, unawaited (the feed paints first; the strip streams in). Resolves null for none or a failed load. */
  challengePromise?: Promise<ChallengePayload | null>
  /** The user's Spotify playlist; null when playlists are not set up (no strip). */
  playlist?: PlaylistState | null
}

// One layout at a time (PRD "Breakpoints"): desktop at 900px and wider when at least
// 540px tall; tablet at 640–899px when at least 680px tall; otherwise the Snap feed,
// which adapts to short and landscape viewports (phones in landscape, even 900px+ wide
// ones, and browser zoom). The server (and hydration) renders the layout guessed from
// the request headers (`initialLayout`: Snap for phones, else desktop). feed.css hides
// the guessed tree wherever it is not the viewport's layout and shows that layout's
// skeleton instead until the client switches, so a wrong guess never flashes the wrong layout.
// The shell (shell.css) shows its rail under the same desktop condition.
// feed.css and shell.css repeat these rules: lib/breakpoints.test.ts checks every copy.
type Layout = FeedLayout
const QUERIES = [DESKTOP_QUERY, TABLET_QUERY]
const subscribeLayout = (cb: () => void) => {
  const ms = QUERIES.map((q) => matchMedia(q))
  ms.forEach((m) => m.addEventListener("change", cb))
  return () => ms.forEach((m) => m.removeEventListener("change", cb))
}
const currentLayout = (): Layout =>
  matchMedia(QUERIES[0]).matches ? "desktop" : matchMedia(QUERIES[1]).matches ? "tablet" : "phone"
/** true for the server render and hydration, false once the client has taken over. */
const noSubscribe = () => () => {}
const useHydrating = () => useSyncExternalStore(noSubscribe, () => false, () => true)

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export function FeedClient({ recommendations, filling = true, initialSavedIds, musicPlatform, initialLayout = "phone", challengePromise, playlist }: FeedClientProps) {
  // Generate requests (mount top-up + Load more) share one re-entry guard, so
  // a user's own "Load more" can't collide with the background top-up.
  const generation = useFeedGeneration()
  const isGenerating = generation.generating
  const router = useRouter()

  // Stateful rec list: seeded from the prop on mount. The append-poller below
  // grows this list in the background. Existing cards (earlier indices) are never
  // reordered or removed — appended recs land at the end. Keyed by
  // artist_id so React never remounts an existing card on append.
  const [recs, setRecs] = useState<CardArtist[]>(recommendations)
  // A Regenerate whose new list wasn't there yet: the old cards wait on screen for it (see regenerate).
  const replacingRef = useRef(false)

  // Append-poller: after first paint, poll for newly-confirmed cards that the
  // background after() block has written. Appends deduped, playable-only recs to
  // the end of the list without disturbing the current/earlier cards.
  const { restart: restartFeedFill } = useFeedFill<CardArtist>({
    initialIds: recommendations.map((r) => r.id),
    // A full list with enough left to rate does not grow, so there is nothing to poll for.
    targetCount: filling || recommendations.length < FEED_LOW ? FEED_SIZE : 0,
    onAppend: (newRecs) => {
      // The new list after a Regenerate has arrived: it takes the unrated cards' place; the rated ones stay.
      const replacing = replacingRef.current
      replacingRef.current = false
      const { signals } = triageRef.current
      setRecs((prev) => {
        const kept = replacing ? prev.filter((r) => signals.has(r.id)) : prev
        const seenIds = new Set(kept.map((r) => r.id))
        const deduped = newRecs.filter((r) => !seenIds.has(r.id))
        if (deduped.length === 0 && kept === prev) return prev
        return [...kept, ...deduped]
      })
    },
  })

  // Background top-up: when few unrated artists are left (the server has already used its reserve), generate more on mount and
  // surface the results via router.refresh() once done. The in-flight run is
  // reflected on the button (shared generation guard). Silent: a 429 / failure
  // just no-ops, then refresh shows whatever's available. router.refresh() is a
  // soft refresh (preserves scroll/state), and it doesn't remount this client
  // component, so the mount-only effect won't loop.
  // StrictMode (dev) re-runs this effect on the same instance: the second run
  // reuses the first run's POST instead of firing another (which would 429 and
  // skip restartFeedFill). Production runs it once, so the ref starts empty.
  const topUpRef = useRef<Promise<GenerateResult | null> | null>(null)
  useEffect(() => {
    if (recommendations.length >= FEED_LOW) return
    let cancelled = false
    topUpRef.current ??= generation.requestMore({ silent: true })
    void topUpRef.current.then((r) => {
      if (r === null || cancelled) return
      // New cards land server-side; restart the poller so they surface
      // without waiting for a hard navigation (router.refresh() alone
      // doesn't re-arm an already-stopped/never-started poller).
      if (r.ok) restartFeedFill()
      router.refresh()
    })
    return () => {
      cancelled = true
    }
    // Mount-only: deliberately not re-firing on recommendations identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Unmount (navigation): release the generation guard so a run still in
  // flight stays quiet, and don't refresh the page the user moved to. Separate
  // from the top-up effect, which returns early on a full queue.
  const aliveRef = useRef(true)
  const releaseGeneration = generation.release
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      releaseGeneration()
    }
  }, [releaseGeneration])

  // Selection, verdicts (feedback signals), saves and playback, shared by all
  // layouts (so resizing keeps them). Serialization and rollback live in the feedback/saves hooks.
  const triage = useFeedTriage(recs, musicPlatform, initialSavedIds)
  const triageRef = useRef(triage)
  useEffect(() => { triageRef.current = triage })
  const { savedIds } = triage
  // Browser Back restores this page from the router cache as it first loaded (rated cards unrated again).
  // Leaving after a decision or save drops that cache (router.refresh), so Back loads the queue fresh.
  const [loaded] = useState({ signals: triage.signals, savedIds })
  useEffect(() => () => {
    const t = triageRef.current
    if (t.signals !== loaded.signals || t.savedIds !== loaded.savedIds) router.refresh()
  }, [loaded, router])

  // Saved badge in the rail / tab bar: artists saved since the feed opened.
  const [savedAtMount] = useState(savedIds.size)
  useShellBadge("/saved", Math.max(0, savedIds.size - savedAtMount))
  // Feed badge: artists still undecided (hidden at zero).
  useShellBadge("/feed", triage.remaining)
  // The server snapshot is used for SSR and for hydration, so both render `initialLayout`.
  const layout = useSyncExternalStore(subscribeLayout, currentLayout, () => initialLayout)
  const hydrating = useHydrating()
  // The layout whose tree is mounted and showing (set by the layout itself); until it is the
  // current one (a layout's chunk still loading) the keyboard shortcuts stay inert.
  const [shown, setShown] = useState<Layout | null>(null)
  const mounted = shown !== null
  // After the page's load event (artwork, fonts) and then when the browser is idle.
  useEffect(() => {
    if (!mounted) return
    let idle = 0
    let timer = 0
    const schedule = () => {
      if (typeof requestIdleCallback === "function") idle = requestIdleCallback(preloadLayouts, { timeout: 5000 })
      else timer = window.setTimeout(preloadLayouts, 2000) // Safari before 18 has no requestIdleCallback
    }
    if (document.readyState === "complete") schedule()
    else window.addEventListener("load", schedule, { once: true })
    return () => {
      window.removeEventListener("load", schedule)
      if (idle) cancelIdleCallback(idle)
      clearTimeout(timer)
    }
  }, [mounted])

  /**
   * Regenerate: the server swaps the unrated queue for a fresh batch (replace mode, no queue cap;
   * a cooldown is retried quietly). The list then becomes the server's fresh one; rated artists
   * stay in History / Saved. If the batch isn't written yet or can't be read (offline), every card stays
   * until the poller brings the new ones, which then take the unrated cards' place (#327).
   * "both" then updates the playlist; the server waits until the new Feed is complete.
   */
  async function regenerate(choice: RegenChoice) {
    // "both" can't update the playlist after a dropped request (the new Feed may not exist): the toast says so.
    const lost = choice === "both" ? "Lost the connection. Looking for your new Feed. Your playlist wasn't updated." : undefined
    const r = await generation.requestMore({ replace: true, lost })
    // Left the Feed meanwhile: the playlist part of the choice still holds.
    if (choice === "both" && r?.ok && !aliveRef.current) void playlistControls.send()
    if (r === null || !aliveRef.current) return
    if (r.kind === "unauthorized") {
      window.location.href = "/sign-in" // eslint-disable-line react-hooks/immutability -- full reload to sign-in
      return
    }
    // Nothing new: the server kept the old queue, so keep what is on screen too, rated cards included.
    if (r.kind === "empty") {
      toast(NO_NEW_ARTISTS)
      return
    }
    // A dropped request (status 0) is not a failed one: the server usually finished, so look for its Feed.
    if (!r.ok && r.status !== 0) return
    const res = await fetch("/api/recommendations").catch(() => null)
    const data = res?.ok ? ((await res.json().catch(() => ({}))) as { recommendations?: CardArtist[] }) : {}
    if (!aliveRef.current) return
    const fresh = (data.recommendations ?? []).filter(isPlayable)
    const { signals, select } = triageRef.current
    replacingRef.current = fresh.length === 0
    if (fresh.length > 0) setRecs(fresh)
    // Start the fresh batch at its top, not wherever the old selection lands in it.
    if (fresh.length > 0) {
      select(firstUndecided(fresh.map((a) => a.id), signals))
      // A fresh layout mount (keyed below): a clean swap instead of the old rows animating out (desktop)
      // or the snap scroller anchoring to the old card's new spot (phone). Keyboard focus comes back after.
      refocusRegen.current = document.activeElement instanceof HTMLElement && document.activeElement.matches(".ev-regen")
      setBatch((b) => b + 1)
    }
    if (fresh.length > 0) restartFeedFill(fresh.map((a) => a.id))
    else restartFeedFill([...signals.keys()], signals.size + FEED_SIZE) // the rated cards stay on screen
    // Not when the request was lost and the list can't be read either: offline, a refresh reloads the whole page to a blank one.
    if (r.ok || res?.ok) router.refresh()
    if (choice === "both" && r.ok) void playlistControls.send([...fresh.map((a) => a.id), ...signals.keys()])
  }

  const [confirmOpen, setConfirmOpen] = useState(false)
  const [batch, setBatch] = useState(0)
  const refocusRegen = useRef(false)
  useEffect(() => {
    if (!refocusRegen.current) return
    refocusRegen.current = false
    document.querySelector<HTMLElement>(".ev-wander-ctl .ev-regen, .ev-m-topbar .ev-regen")?.focus()
  }, [batch])
  function requestRegenerate() {
    const plan = regenPlan(triage.remaining, readRegenSkip(), localDay(), playlistChoice)
    if (plan === "ask") setConfirmOpen(true)
    else void regenerate(plan)
  }

  // Held here, not in the strip: a regenerate remounts the layout (and the strip) mid-send.
  const playlistControls = usePlaylist(playlist ?? null)
  const playlistChoice: PlaylistChoice = !playlistControls.url ? "none" : playlistControls.updatesLeft === 0 ? "limit" : "ready"
  const inPlaylist = new Set(playlistControls.artistIds)
  const strip = playlist && (
    <PlaylistStrip
      {...playlistControls}
      changed={playlistControls.changed || recs.some((r) => !inPlaylist.has(r.id))}
      waiting={isGenerating}
      onSend={() => void playlistControls.send(recs.map((r) => r.id))}
    />
  )
  const challenge = challengePromise && (
    <Suspense fallback={<ChallengeSkeleton />}>
      <ChallengeSlot challengePromise={challengePromise} />
    </Suspense>
  )
  const View = layout === "desktop" ? FeedDesktop : layout === "tablet" ? FeedTablet : FeedSnap
  return (
    <>
      <FeedShortcuts triage={triage} enabled={shown === layout} />
      <RegenerateDialog
        open={confirmOpen}
        remaining={triage.remaining}
        playlist={playlistChoice}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={(choice, skipToday) => {
          if (skipToday) writeRegenSkip(playlistChoice === "none" ? localDay() : `${localDay()}:${choice}`)
          setConfirmOpen(false)
          void regenerate(choice)
        }}
      />
      {/* Server render and hydration: where CSS hides the guessed tree (the guess doesn't match the
          viewport), the skeleton for the viewport shows in its place (feed.css, .ev-guess-skel).
          The client's first render replaces it with the right layout or that layout's loading
          skeleton, which draws the same frame. */}
      {hydrating && (
        <div className="ev-guess-skel" data-guess={initialLayout}>
          <FeedSkeleton />
        </div>
      )}
      <View key={batch} triage={triage} onLoadMore={requestRegenerate} generating={isGenerating} playlist={strip} playlistLink={playlistControls.url && <OpenPlaylist url={playlistControls.url} updatedAt={playlistControls.updatedAt} />} challenge={challenge} onShown={setShown} />
    </>
  )
}
