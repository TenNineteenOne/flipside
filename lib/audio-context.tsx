"use client"

import { createContext, useContext, useRef, useState, useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react"
import { toast } from "sonner"
import type { Track } from "@/lib/music-provider/types"

/** Who a track is played for: `id` names the owner (a Feed artist, a landing card), so a shared track shows on one card. */
export interface PlayingArtist {
  id: string
  name: string
  imageUrl: string | null
  color?: string | null
}

export interface AudioState {
  currentTrack: Track | null
  /** The `id` play() was given with the loaded track; null when nothing is loaded. */
  artistId: string | null
  artistName: string
  artistImageUrl: string | null
  artistColor: string | null
  isPlaying: boolean
}

interface AudioContextValue extends AudioState {
  play: (track: Track, artist: PlayingArtist) => void
  pause: () => void
  resume: () => void
  stop: () => void
}

export const AudioContext = createContext<AudioContextValue | null>(null)

export function useAudio() {
  const ctx = useContext(AudioContext)
  if (!ctx) throw new Error("useAudio must be used inside AudioProvider")
  return ctx
}

// Progress ticks every 250ms while playing, so it lives outside AudioContext:
// only components that draw a progress bar subscribe, instead of every useAudio()
// consumer (the whole feed tree) re-rendering on each tick.
interface ProgressStore { subscribe: (l: () => void) => () => void; get: () => number }
const ProgressContext = createContext<ProgressStore | null>(null)
const zero = () => 0

/** Playback progress 0..1. With `active` false it returns 0 and never re-renders on ticks. */
export function useAudioProgress(active = true) {
  const store = useContext(ProgressContext)
  if (!store) throw new Error("useAudioProgress must be used inside AudioProvider")
  return useSyncExternalStore(store.subscribe, active ? store.get : zero, zero)
}

/**
 * At most one `report` per `ms`: the first tick reports at once, ticks inside the window are
 * folded into one trailing report when it closes, so the last value (a pause) is never dropped.
 */
export function createThrottle(report: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | null = null
  let trailing = false
  const cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
    trailing = false
  }
  const tick = () => {
    if (timer) { trailing = true; return }
    report()
    timer = setTimeout(() => {
      timer = null
      if (trailing) { trailing = false; tick() }
    }, ms)
  }
  return { tick, cancel }
}

export interface PlayerDeps {
  /** Builds the one audio element. Called by the first play(), which is a tap, so a phone lets the element play on. */
  create: () => HTMLAudioElement
  set: (update: (prev: AudioState) => AudioState) => void
  setProgress: (p: number) => void
  error: (message: string) => void
}

export interface Player {
  play(track: Track, artist: PlayingArtist): void
  pause(): void
  resume(): void
  stop(): void
  /** Leaving the app: stop the sound, release the element. */
  dispose(): void
}

const IDLE: AudioState = { currentTrack: null, artistId: null, artistName: "", artistImageUrl: null, artistColor: null, isPlaying: false }

/**
 * The player, framework-free: ONE audio element for every track, its `src` swapped. A phone allows
 * play() outside a tap (a card scrolling into view hands the music over) only on an element that a
 * tap has already played, so a `new Audio()` per card could go silent there (#342, unverified on iOS).
 */
export function createPlayer({ create, set, setProgress, error }: PlayerDeps): Player {
  let audio: HTMLAudioElement | null = null
  // A track is loaded (play() until stop()): only then do the element's events mean anything.
  let loaded = false
  let playId = 0
  const throttle = createThrottle(() => {
    const dur = audio?.duration
    if (!audio || !loaded || !dur || isNaN(dur)) return
    setProgress(Math.max(0, Math.min(1, audio.currentTime / dur)))
  }, 250)
  // System pauses (phone call, headphones unplugged, lock-screen button) never go through pause().
  // Same-value updates keep `prev` so useAudio() consumers don't re-render.
  const setPlaying = (isPlaying: boolean) => {
    if (loaded) set((prev) => (prev.isPlaying === isPlaying ? prev : { ...prev, isPlaying }))
  }
  const element = () => {
    if (audio) return audio
    const el = (audio = create())
    el.ontimeupdate = () => { if (loaded) throttle.tick() }
    el.onended = () => {
      if (!loaded) return
      throttle.cancel()
      setProgress(0) // the button is Play again: a full bar beside it read as still at the end
      setPlaying(false)
    }
    el.onerror = () => {
      if (!loaded) return
      setPlaying(false)
      error("Couldn't play this preview")
    }
    el.onpause = () => setPlaying(false)
    el.onplaying = () => setPlaying(true)
    return el
  }
  // An empty src would fire an error event; no src attribute and load() just empties the element.
  const empty = (el: HTMLAudioElement) => {
    el.pause()
    el.removeAttribute("src")
    el.load()
  }

  return {
    play(track, artist) {
      if (!track.previewUrl) return
      const el = element()
      const id = ++playId
      throttle.cancel()
      loaded = true
      el.src = track.previewUrl
      // play() can reject (e.g. expired preview URL) after isPlaying is set below: roll it back,
      // unless a newer play()/stop() has taken over the element by then.
      el.play().catch(() => {
        if (id === playId) setPlaying(false)
      })
      setProgress(0)
      set(() => ({ currentTrack: track, artistId: artist.id, artistName: artist.name, artistImageUrl: artist.imageUrl, artistColor: artist.color ?? null, isPlaying: true }))
    },

    pause() {
      audio?.pause()
      set((prev) => ({ ...prev, isPlaying: false }))
    },

    resume() {
      const el = audio
      if (!el || !loaded) return
      const id = playId
      if (el.error) el.load() // a failed load never plays again without one (retry after going offline)
      el.play().catch(() => {
        if (id === playId) setPlaying(false)
      })
      set((prev) => ({ ...prev, isPlaying: true }))
    },

    stop() {
      throttle.cancel()
      loaded = false
      playId++
      if (audio) empty(audio)
      setProgress(0)
      set(() => IDLE)
    },

    dispose() {
      throttle.cancel()
      loaded = false
      playId++
      if (audio) empty(audio)
      audio = null
    },
  }
}

export function AudioProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AudioState>(IDLE)
  const progressRef = useRef(0)
  const listenersRef = useRef(new Set<() => void>())
  const setProgress = useCallback((p: number) => {
    if (progressRef.current === p) return
    progressRef.current = p
    listenersRef.current.forEach((l) => l())
  }, [])
  const progressStore = useMemo<ProgressStore>(() => ({
    subscribe: (l) => { listenersRef.current.add(l); return () => { listenersRef.current.delete(l) } },
    get: () => progressRef.current,
  }), [])

  const playerRef = useRef<Player | null>(null)
  const player = (playerRef.current ??= createPlayer({ create: () => new Audio(), set: setState, setProgress, error: (m) => { toast.error(m) } }))
  useEffect(() => () => player.dispose(), [player])
  const { play, pause, resume, stop } = player

  const value = useMemo(() => ({ ...state, play, pause, resume, stop }), [state, play, pause, resume, stop])

  return (
    <AudioContext.Provider value={value}>
      <ProgressContext.Provider value={progressStore}>{children}</ProgressContext.Provider>
    </AudioContext.Provider>
  )
}
