import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createPlayer, createThrottle, type AudioState } from "./audio-context"
import type { Track } from "@/lib/music-provider/types"

describe("createThrottle (playback progress ticks)", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("reports the first tick at once and folds ticks inside the window into one trailing report", () => {
    const report = vi.fn()
    const t = createThrottle(report, 250)
    t.tick()
    expect(report).toHaveBeenCalledTimes(1)
    t.tick()
    t.tick()
    expect(report).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(250)
    expect(report).toHaveBeenCalledTimes(2) // the last value (e.g. a pause) is not dropped
    vi.advanceTimersByTime(1000)
    expect(report).toHaveBeenCalledTimes(2)
  })

  it("cancel drops the pending trailing report and frees the next tick", () => {
    const report = vi.fn()
    const t = createThrottle(report, 250)
    t.tick()
    t.tick()
    t.cancel()
    vi.advanceTimersByTime(250)
    expect(report).toHaveBeenCalledTimes(1)
    t.tick()
    expect(report).toHaveBeenCalledTimes(2)
  })
})

/** An audio element's surface, with the browser's events fired by hand. */
class FakeAudio {
  src = ""
  paused = true
  duration = 100
  currentTime = 0
  error: unknown = null
  playResult: Promise<void> = Promise.resolve()
  ontimeupdate?: () => void
  onended?: () => void
  onerror?: () => void
  onpause?: () => void
  onplaying?: () => void
  play() { this.paused = false; return this.playResult }
  pause() { this.paused = true }
  load() {}
  removeAttribute(name: string) { if (name === "src") this.src = "" }
  fire(name: "onended" | "onerror" | "onpause" | "onplaying" | "ontimeupdate") { this[name]?.() }
}

const track = (id: string): Track => ({ id, spotifyTrackId: null, name: id, previewUrl: `https://audio.example.com/${id}.m4a`, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes" })
const owner = (id: string) => ({ id, name: id.toUpperCase(), imageUrl: null })

function player() {
  const created: FakeAudio[] = []
  let state: AudioState = { currentTrack: null, artistId: null, artistName: "", artistImageUrl: null, artistColor: null, isPlaying: false }
  const progress: number[] = []
  const error = vi.fn()
  const p = createPlayer({
    create: () => { const a = new FakeAudio(); created.push(a); return a as unknown as HTMLAudioElement },
    set: (update) => { state = update(state) },
    setProgress: (v) => progress.push(v),
    error,
  })
  return { p, created, state: () => state, progress, error }
}

describe("createPlayer (one audio element for every track)", () => {
  it("creates the element once, on the first play, and swaps its src for the next track", () => {
    const { p, created, state } = player()
    expect(created).toHaveLength(0)
    p.play(track("a"), owner("x"))
    p.play(track("b"), owner("y"))
    expect(created).toHaveLength(1)
    expect(created[0].src).toBe("https://audio.example.com/b.m4a")
    expect(state()).toMatchObject({ artistId: "y", artistName: "Y", isPlaying: true, currentTrack: { id: "b" } })
  })

  it("a track with no preview does nothing, not even create the element", () => {
    const { p, created } = player()
    p.play({ ...track("a"), previewUrl: null }, owner("x"))
    expect(created).toHaveLength(0)
  })

  it("a play() that rejects (an expired preview) rolls isPlaying back", async () => {
    const { p, created, state } = player()
    p.play(track("a"), owner("x"))
    created[0].playResult = Promise.reject(new Error("expired"))
    p.play(track("b"), owner("y"))
    await Promise.resolve()
    expect(state()).toMatchObject({ artistId: "y", isPlaying: false })
  })

  it("an older play()'s rejection is ignored once a newer one is playing", async () => {
    const { p, created, state } = player()
    let reject!: (e: Error) => void
    p.play(track("a"), owner("x")) // first play: element created
    created[0].playResult = new Promise<void>((_, r) => { reject = r })
    p.play(track("b"), owner("y"))
    created[0].playResult = Promise.resolve()
    p.play(track("c"), owner("z"))
    reject(new Error("expired"))
    await Promise.resolve()
    expect(state()).toMatchObject({ artistId: "z", isPlaying: true })
  })

  it("stop clears the state; its own events are ignored and the same element plays again", () => {
    const { p, created, state, error } = player()
    p.play(track("a"), owner("x"))
    p.stop()
    expect(state()).toMatchObject({ currentTrack: null, artistId: null, isPlaying: false })
    created[0].fire("onerror")
    created[0].fire("onended")
    expect(error).not.toHaveBeenCalled()
    p.play(track("b"), owner("y"))
    expect(created).toHaveLength(1)
    expect(state()).toMatchObject({ artistId: "y", isPlaying: true })
  })

  it("the element's events drive the state: pause and playing from the system, ended, error", () => {
    const { p, created, state, error, progress } = player()
    p.play(track("a"), owner("x"))
    created[0].fire("onpause")
    expect(state().isPlaying).toBe(false)
    created[0].fire("onplaying")
    expect(state().isPlaying).toBe(true)
    created[0].fire("onended")
    expect(state().isPlaying).toBe(false)
    expect(progress.at(-1)).toBe(0)
    created[0].fire("onerror")
    expect(error).toHaveBeenCalledWith("Couldn't play this preview")
  })

  it("pause and resume work on the loaded track; resume with nothing loaded does nothing", () => {
    const { p, created, state } = player()
    p.resume()
    expect(created).toHaveLength(0)
    p.play(track("a"), owner("x"))
    p.pause()
    expect(created[0].paused).toBe(true)
    expect(state().isPlaying).toBe(false)
    p.resume()
    expect(created[0].paused).toBe(false)
    expect(state().isPlaying).toBe(true)
  })

  it("resume after stop plays nothing (the emptied element is not a track)", () => {
    const { p, created, state } = player()
    p.play(track("a"), owner("x"))
    p.stop()
    p.resume()
    expect(created[0].paused).toBe(true)
    expect(state().isPlaying).toBe(false)
  })

  it("dispose pauses and empties the element, and its events are ignored after", () => {
    const { p, created, error } = player()
    p.play(track("a"), owner("x"))
    p.dispose()
    expect(created[0].paused).toBe(true)
    expect(created[0].src).toBe("")
    created[0].fire("onerror")
    expect(error).not.toHaveBeenCalled()
  })
})
