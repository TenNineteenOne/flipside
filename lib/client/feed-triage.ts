/**
 * Framework-free Feed triage controller (PRD #182 Modules 6, architecture review 2 candidate 2):
 * what every decision does. It owns the selection, verdict execution (the pure `decide` plan,
 * then send, select, play or pause, toast), the undo and its toast's lifetime, the double-activation
 * guards and the Snap playback hand-over. Feedback, saves, audio, toast and the clock are adapters;
 * `useFeedTriage` is the thin React adapter, and each call gets the adapter's latest render as `input`.
 */
import type { PlayingArtist } from "@/lib/audio-context"
import type { CardArtist } from "@/lib/cards/card-artist"
import { resolveArtistColor } from "@/lib/color-utils"
import { artworkFor } from "@/lib/feed/artwork"
import { decide, type Plan } from "@/lib/feed/decision"
import { DOUBLE_ACTIVATION_MS, isRepeatActivation } from "@/lib/feed/double-activation"
import { firstUndecided, reconcileSelection, step, type Signal, type Signals } from "@/lib/feed/triage-queue"
import type { Track } from "@/lib/music-provider/types"

/** The phone end page is in view: it holds even while artists are unrated (no snap back). */
const END_PAGE = "__end"

export interface JudgeOptions {
  /** true for buttons/keys (repeat "more" un-likes); false for a swipe. */
  toggle: boolean
  /** Move the selection on when the judged artist is the selected one. */
  advance: boolean
}

/** What a call reads: the Feed as the listener sees it now. */
export interface TriageInput {
  /** Every loaded artist id, in feed order. */
  ids: readonly string[]
  byId: ReadonlyMap<string, CardArtist>
  signals: Signals
  savedIds: ReadonlySet<string>
  /** The player: the loaded track, the artist play() was given with it, and whether it plays. */
  player: { trackId: string | null; artistId: string | null; isPlaying: boolean }
}

export interface TriageToast {
  /** Show one toast under `id`. `undo`: its Undo action; `gone`: it closed on its own or was dismissed. */
  show(id: string, message: string, opts: { undo?: () => void; gone: () => void }): void
  dismiss(id: string): void
}

export interface FeedTriageDeps {
  feedback: {
    /** Optimistic; resolves false when the request failed and the verdict rolled back. */
    setSignal(artistId: string, signal: Signal): Promise<boolean>
    restore(artistId: string, previous: Signal | undefined): Promise<boolean>
    /** A save of the artist, sent by `save` once the feedback requests queued before it ran: seen_at stamped by it stays through an Undo. */
    markSeen(artistId: string, save: (after: Promise<void>) => Promise<boolean>): Promise<boolean>
  }
  saves: { toggleSave(artistId: string, after?: Promise<unknown>): Promise<boolean> }
  audio: { play(track: Track, artist: PlayingArtist): void; pause(): void; resume(): void }
  toast: TriageToast
  /** Milliseconds, monotonic (performance.now). */
  now: () => number
  /** The first render's ids and signals: the initial selection is the first undecided artist. */
  initial: Pick<TriageInput, "ids" | "signals">
}

export interface FeedTriageController {
  subscribe(listener: () => void): () => void
  /** The selection as chosen (changes notify subscribers); read it through `selectedId`. */
  chosen(): string | null
  /**
   * Derived, not synced: the chosen artist while it is loaded; at the end of the queue (null) the
   * first newly arrived undecided artist, so appends keep the selection. null on the end page.
   */
  selectedId(input: TriageInput): string | null
  /** The loaded artist whose track is in the player (playing or paused), or null. */
  nowPlayingId(input: TriageInput): string | null
  select(id: string | null): void
  /** Select the neighbour in the visible queue (clamped); returns the new selection. */
  move(input: TriageInput, dir: 1 | -1): string | null
  /**
   * Snap: the artist scrolled into view becomes the selection, decided or not (null: the end
   * page). If another artist's track is playing, this artist's first track takes over; paused or
   * silent audio is left alone.
   */
  becomeCurrent(input: TriageInput, id: string | null): void
  /** Returns null when the artist is unknown or the call is a double activation (ignored). */
  judge(input: TriageInput, artistId: string, signal: Signal, opts: JudgeOptions): Plan | null
  /** Undo the most recent decision while its toast is showing, then reselect that artist. No-op otherwise. */
  undoLast(): void
  save(input: TriageInput, a: CardArtist): void
  togglePlay(input: TriageInput, a: CardArtist): void
  /** Play track `index` of the artist's playable tracks; the playing one toggles pause/resume; a missing one does nothing. */
  playTrack(input: TriageInput, a: CardArtist, index: number): void
  /** Show a toast with no undo (it replaces the current one). */
  notify(message: string): void
  /** Leaving the feed: its toast and its undo go with it. */
  dispose(): void
}

type Undo = NonNullable<Plan["undo"]>
const playable = (a: CardArtist) => a.topTracks.filter((t) => t.previewUrl)

export function createFeedTriage({ feedback, saves, audio, toast, now, initial }: FeedTriageDeps): FeedTriageController {
  let chosen: string | null = firstUndecided(initial.ids, initial.signals)
  const listeners = new Set<() => void>()
  const set = (id: string | null) => {
    if (id === chosen) return
    chosen = id
    for (const l of listeners) l()
  }

  // One toast at a time: each gets a fresh id and the previous one is dismissed.
  // (A reused id merged a new toast into one that was being dismissed, so it
  // vanished with no working undo, and hovering an old toast paused the next.)
  // The undo stays available exactly as long as its toast is up.
  let pending: { undo: Undo; token: object } | null = null
  let toastId: string | null = null
  let toastSeq = 0
  const dismissToast = () => {
    if (toastId !== null) toast.dismiss(toastId)
    toastId = null
  }

  // Double activation: a triage control re-binds to the next artist as soon as one is decided,
  // so a double tap/click (or two quick key presses) would decide a second, unseen artist. An
  // advancing decision on another artist within DOUBLE_ACTIVATION_MS of the last one that moved
  // the selection is ignored. A second decision on the same artist (un-like) still goes through,
  // unless it repeats the same control inside the window (isRepeatActivation).
  let lastAdvance: { artistId: string; at: number } | null = null
  let lastTap: { key: string; at: number } | null = null
  const repeated = (key: string) => {
    const at = now()
    const repeat = isRepeatActivation(lastTap, key, at)
    lastTap = { key, at }
    return repeat
  }

  const selectedId = (input: TriageInput) =>
    chosen === END_PAGE ? null : reconcileSelection(input.ids, input.signals, chosen)
  const nowPlayingId = ({ player, byId }: TriageInput) =>
    player.trackId !== null && player.artistId !== null && byId.has(player.artistId) ? player.artistId : null

  const playArtist = (a: CardArtist, index = 0) => {
    const t = playable(a)[index]
    if (t) audio.play(t, { id: a.id, name: a.name, imageUrl: artworkFor(a), color: resolveArtistColor(a.artistColor, a.name) })
    else audio.pause()
  }

  const undoLast = () => {
    const u = pending?.undo
    if (!u) return
    pending = null
    dismissToast()
    void feedback.restore(u.artistId, u.restore)
    set(u.artistId)
  }

  const notify = (message: string, undo: Undo | null = null) => {
    const token = {}
    pending = undo ? { undo, token } : null
    dismissToast()
    const id = `feed-triage-${++toastSeq}`
    toastId = id
    toast.show(id, message, {
      // A dying older toast's Undo must not undo the newer decision.
      undo: undo ? () => { if (pending?.token === token) undoLast() } : undefined,
      gone: () => { if (pending?.token === token) pending = null },
    })
    return id
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    chosen: () => chosen,
    selectedId,
    nowPlayingId,
    select: set,

    move(input, dir) {
      const id = step(input.ids, input.signals, selectedId(input), dir)
      if (id) set(id)
      return id
    },

    becomeCurrent(input, id) {
      set(id ?? END_PAGE)
      const a = id ? input.byId.get(id) : undefined
      if (a && input.player.isPlaying && nowPlayingId(input) !== a.id) playArtist(a)
    },

    judge(input, artistId, signal, opts) {
      const a = input.byId.get(artistId)
      if (!a || repeated(`${signal}:${artistId}`)) return null
      const at = now()
      if (opts.advance && lastAdvance !== null && lastAdvance.artistId !== artistId && at - lastAdvance.at < DOUBLE_ACTIVATION_MS) return null
      const before = selectedId(input)
      const playingArtistId = input.player.isPlaying ? nowPlayingId(input) : null
      const plan = decide({ ids: input.ids, signals: input.signals, selectedId: before, playingArtistId }, { artistId, name: a.name, signal, ...opts })
      // A new window only when the selection moved: an un-like, which leaves it in place, starts none.
      if (opts.advance && plan.selectId !== before) lastAdvance = { artistId, at }
      const sent = plan.send.kind === "set" ? feedback.setSignal(artistId, plan.send.signal) : null
      set(plan.selectId)
      if (plan.audio.kind === "play") {
        const next = input.byId.get(plan.audio.artistId)
        if (next) playArtist(next)
      } else if (plan.audio.kind === "pause") audio.pause()
      const shown = plan.message ? notify(plan.message, plan.undo) : null
      // The request failed and the verdict rolled back (the feedback adapter toasts the error): this
      // decision's "… Undo" toast would describe something that did not happen, so it goes, with its undo.
      void sent?.then((ok) => {
        if (ok || !shown || toastId !== shown) return
        pending = null
        dismissToast()
      })
      return plan
    },

    undoLast,

    save(input, a) {
      if (repeated(`save:${a.id}`)) return
      const was = input.savedIds.has(a.id)
      const shown = notify(was ? `Removed ${a.name} from Saved` : `Saved ${a.name}`)
      // A save stamps seen_at: it goes after this artist's feedback requests already queued, and an Undo of a
      // Like/Pass on this card leaves it stamped (the feedback controller waits for this answer before it decides,
      // so a failed save marks nothing).
      const saved = was ? saves.toggleSave(a.id) : feedback.markSeen(a.id, (after) => saves.toggleSave(a.id, after))
      // Failed and rolled back (the saves adapter toasts the error): the "Saved …" toast goes, as judge's does.
      void saved.then((ok) => {
        if (!ok && toastId === shown) dismissToast()
      })
    },

    togglePlay(input, a) {
      if (nowPlayingId(input) !== a.id) playArtist(a)
      else if (input.player.isPlaying) audio.pause()
      else audio.resume()
    },

    playTrack(input, a, index) {
      const t = playable(a)[index]
      if (!t) return // no such track (e.g. "3" on a one-preview artist): leave playback alone
      if (input.player.trackId !== t.id || nowPlayingId(input) !== a.id) playArtist(a, index)
      else if (input.player.isPlaying) audio.pause()
      else audio.resume()
    },

    notify: (message) => void notify(message),

    dispose() {
      pending = null
      dismissToast()
    },
  }
}
