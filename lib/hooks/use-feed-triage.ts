"use client"

import { createElement, Fragment, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { Undo2 } from "lucide-react"
import { useAudio } from "@/lib/audio-context"
import { createFeedTriage, type JudgeOptions, type TriageInput, type TriageToast } from "@/lib/client/feed-triage"
import { counts, remaining, visibleQueue, type Signal } from "@/lib/feed/triage-queue"
import { tuning } from "@/lib/feed/tuning"
import { getArtistLink, getShareableArtistLink, type MusicPlatform } from "@/lib/music-links"
import { useArtistFeedback } from "@/lib/hooks/use-artist-feedback"
import { useArtistSaves } from "@/lib/hooks/use-artist-saves"
import type { CardArtist } from "@/lib/cards/card-artist"
import type { Track } from "@/lib/music-provider/types"

export type { JudgeOptions }

const TOAST_MS = 5000
/** Keep in step with the top-right toast offsets in components/feed/feed.css. */
const SHORT = "(height < 480px)"

// Prototype's Undo: icon, label and the Z key hint (hidden on touch / narrow screens by feed.css).
const UNDO_LABEL = createElement(
  Fragment,
  null,
  createElement(Undo2, { size: 14, "aria-hidden": true }),
  "Undo",
  createElement("kbd", { className: "ev-kbd", "aria-hidden": true }, "Z"),
)

/** The controller's toasts as sonner draws them. */
const sonnerToast: TriageToast = {
  show(id, message, { undo, gone }) {
    toast(message, {
      id,
      duration: TOAST_MS,
      unstyled: true,
      // Short viewports (phones in landscape: the Snap feed) have no room above the triage bar:
      // the toast goes to the top right of the feed area instead (feed.css sets the offsets).
      position: matchMedia(SHORT).matches ? "top-right" : "bottom-left",
      classNames: { toast: "ev-toast", title: "ev-toast-text", actionButton: "ev-toast-undo" },
      action: undo ? { label: UNDO_LABEL, onClick: undo } : undefined,
      onAutoClose: gone,
      onDismiss: gone,
    })
  },
  dismiss: (id) => void toast.dismiss(id),
}

const linkRef = (a: CardArtist) => ({ artistId: a.id, spotifyId: a.spotifyId ?? null, artistName: a.name })

/**
 * React adapter for the Feed triage controller (`createFeedTriage`, lib/client/feed-triage): one
 * controller per mount, fed the latest render as its input. Every feed presentation (desktop,
 * tablet and Snap) reads the same object.
 */
export function useFeedTriage(artists: CardArtist[], musicPlatform: MusicPlatform, initialSavedIds?: string[]) {
  const audio = useAudio()
  // Same error copy the feed has always passed.
  const { signals, setSignal, restore, markSeen } = useArtistFeedback({
    errorMessages: {
      undoFailed: "Couldn't undo. Try again.",
      saveFailed: "Couldn't save feedback. Try again.",
    },
  })
  const { savedIds, toggleSave } = useArtistSaves({ initialSavedIds })

  const ids = useMemo(() => artists.map((a) => a.id), [artists])
  const byId = useMemo(() => new Map(artists.map((a) => [a.id, a])), [artists])
  const { play, pause, resume } = audio
  const [c] = useState(() =>
    createFeedTriage({
      feedback: { setSignal, restore, markSeen },
      saves: { toggleSave },
      audio: { play, pause, resume },
      toast: sonnerToast,
      now: () => performance.now(),
      initial: { ids, signals },
    }),
  )
  useEffect(() => () => c.dispose(), [c])

  useSyncExternalStore(c.subscribe, c.chosen, c.chosen) // re-render on a new choice; selectedId derives from it
  const trackId = audio.currentTrack?.id ?? null
  const input: TriageInput = useMemo(
    () => ({ ids, byId, signals, savedIds, player: { trackId, artistId: audio.artistId, isPlaying: audio.isPlaying } }),
    [ids, byId, signals, savedIds, trackId, audio.artistId, audio.isPlaying],
  )
  const selectedId = c.selectedId(input)
  const nowPlayingId = c.nowPlayingId(input)
  const nowPlayingArtist = nowPlayingId ? byId.get(nowPlayingId) ?? null : null
  const playingArtistId = audio.isPlaying ? nowPlayingId : null

  /** The loaded track on this artist's card (progress ring, current chip / row); by artist, as tracks can be shared. */
  const isCurrentTrack = useCallback((a: CardArtist, t: Track) => nowPlayingId === a.id && trackId === t.id, [nowPlayingId, trackId])
  const isPlaying = useCallback((a: CardArtist) => a.id === playingArtistId, [playingArtistId])
  const togglePlay = useCallback((a: CardArtist) => c.togglePlay(input, a), [c, input])
  const playTrack = useCallback((a: CardArtist, index: number) => c.playTrack(input, a, index), [c, input])
  const judge = useCallback((artistId: string, signal: Signal, opts: JudgeOptions) => c.judge(input, artistId, signal, opts), [c, input])
  const save = useCallback((a: CardArtist) => c.save(input, a), [c, input])
  const move = useCallback((dir: 1 | -1) => c.move(input, dir), [c, input])
  const becomeCurrent = useCallback((id: string | null) => c.becomeCurrent(input, id), [c, input])
  const notify = c.notify

  /** The artist on the user's preferred platform. */
  const artistLink = useCallback((a: CardArtist) => getArtistLink(musicPlatform, linkRef(a)), [musicPlatform])

  /** Share sheet when available, else copy the link. A dismissed sheet is not an error. */
  const share = useCallback(
    async (a: CardArtist) => {
      const url = getShareableArtistLink(musicPlatform, linkRef(a))
      if (navigator.share) {
        try {
          // Just the link: the messaging app's preview card names the artist; the sender adds their own words.
          await navigator.share({ url })
          return
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") return
          // Share refused (e.g. not allowed here): fall through to copying.
        }
      }
      try {
        await navigator.clipboard.writeText(url)
        notify(`Link to ${a.name} copied`)
      } catch {
        toast.error("Couldn't copy link")
      }
    },
    [musicPlatform, notify],
  )

  const visible = useMemo(
    () => visibleQueue(ids, signals).map((id) => byId.get(id)!),
    [ids, signals, byId],
  )

  const tuningValue = useMemo(() => tuning(artists, signals), [artists, signals])

  return {
    /** Every loaded artist id, in feed order (the progress strip). */
    ids,
    /** Every loaded artist by id. */
    byId,
    signals,
    savedIds,
    selectedId,
    selected: selectedId ? byId.get(selectedId) ?? null : null,
    select: c.select,
    becomeCurrent,
    move,
    visible,
    remaining: remaining(ids, signals),
    total: ids.length,
    counts: counts(ids, signals),
    /** Genres liked artists lean toward (≤6) and passed ones away from (≤4). */
    tuning: tuningValue,
    nowPlayingArtist,
    isCurrentTrack,
    isPlaying,
    togglePlay,
    playTrack,
    judge,
    undoLast: c.undoLast,
    save,
    musicPlatform,
    artistLink,
    share,
  }
}

export type FeedTriage = ReturnType<typeof useFeedTriage>
