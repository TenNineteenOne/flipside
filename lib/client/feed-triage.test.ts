import { describe, it, expect, vi } from "vitest"
import { createArtistFeedback, createArtistSaves } from "./artist-signals"
import { createFeedTriage, type TriageInput } from "./feed-triage"
import type { CardArtist } from "@/lib/cards/card-artist"
import type { Track } from "@/lib/music-provider/types"

const track = (id: string, previewUrl: string | null = `https://audio.example.com/${id}.m4a`): Track => ({
  id, spotifyTrackId: null, name: id, previewUrl, durationMs: 1, albumName: "", albumImageUrl: null, source: "itunes",
})
const artist = (id: string, tracks = [track(`${id}1`), track(`${id}2`)]): CardArtist => ({
  id, name: id.toUpperCase(), spotifyId: null, genres: [], imageUrl: null, popularity: 0, artistColor: null,
  why: { sourceArtists: [], genres: [] }, topTracks: tracks,
})

/** A fetch whose calls resolve only when the test says so. */
function controlledFetch() {
  const calls: Array<{ url: string; method: string; resolve: (ok: boolean) => void }> = []
  const fetchImpl = vi.fn((url: string, init?: RequestInit) =>
    new Promise<Response>((res) => {
      calls.push({ url, method: init?.method ?? "GET", resolve: (ok) => res({ ok, status: ok ? 200 : 500 } as Response) })
    }),
  ) as unknown as typeof fetch
  return { fetchImpl, calls }
}
const flush = () => new Promise((r) => setTimeout(r, 0))

/**
 * The controller with the real feedback and saves controllers (over a controlled fetch), a fake
 * player, a fake toast host and a hand-turned clock. `input()` is the Feed as a render would see it.
 */
function feed(artists = [artist("a"), artist("b"), artist("c")]) {
  const net = controlledFetch()
  const errors = { error: vi.fn() }
  const feedback = createArtistFeedback({ fetchImpl: net.fetchImpl, toast: errors })
  const saves = createArtistSaves({ fetchImpl: net.fetchImpl, toast: errors })
  const player = { trackId: null as string | null, artistId: null as string | null, isPlaying: false }
  const audio = {
    play: vi.fn((t: Track, who: { id: string }) => Object.assign(player, { trackId: t.id, artistId: who.id, isPlaying: true })),
    pause: vi.fn(() => { player.isPlaying = false }),
    resume: vi.fn(() => { player.isPlaying = true }),
  }
  const shown = new Map<string, { message: string; undo?: () => void; gone: () => void }>()
  const toast = {
    show: vi.fn((id: string, message: string, o: { undo?: () => void; gone: () => void }) => void shown.set(id, { message, ...o })),
    dismiss: vi.fn((id: string) => {
      const t = shown.get(id)
      shown.delete(id)
      t?.gone() // sonner calls onDismiss for a dismissed toast
    }),
  }
  let clock = 10_000
  const ids = artists.map((a) => a.id)
  const byId = new Map(artists.map((a) => [a.id, a]))
  const input = (): TriageInput => ({
    ids, byId, signals: feedback.store.snapshot(), savedIds: new Set(saves.store.snapshot().keys()), player: { ...player },
  })
  const c = createFeedTriage({ feedback, saves, audio, toast, now: () => clock, initial: { ids, signals: new Map() } })
  /** The one toast showing, or undefined. */
  const current = () => [...shown.values()].at(-1)
  return {
    c, net, audio, player, shown, toast, current, input, feedback,
    tick: (ms: number) => { clock += ms },
    judge: (id: string, signal: "thumbs_up" | "thumbs_down" | "skip", toggle = true) => c.judge(input(), id, signal, { toggle, advance: true }),
    selected: () => c.selectedId(input()),
  }
}
const BUTTON = { toggle: true, advance: true }

describe("judge", () => {
  it("sends the verdict, moves the selection on and shows one toast with an Undo", async () => {
    const f = feed()
    expect(f.selected()).toBe("a")
    const plan = f.judge("a", "thumbs_down")
    expect(plan?.selectId).toBe("b")
    expect(f.feedback.store.get("a")).toBe("thumbs_down")
    await flush()
    expect(f.net.calls.map((x) => x.method)).toEqual(["POST"])
    expect(f.selected()).toBe("b")
    expect(f.current()?.message).toBe("Less like A")
    expect(f.current()?.undo).toBeTypeOf("function")
  })

  it("an un-like sends the delete, keeps the selection and has no Undo", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.c.select("a")
    f.tick(1000)
    f.judge("a", "thumbs_up")
    expect(f.feedback.store.get("a")).toBeUndefined()
    expect(f.selected()).toBe("a")
    expect(f.current()).toMatchObject({ message: "Removed like from A", undo: undefined })
  })

  it("judging the playing artist hands playback to the next one; the last one pauses", () => {
    const f = feed([artist("a"), artist("b")])
    f.c.togglePlay(f.input(), artist("a"))
    f.judge("a", "thumbs_down")
    expect(f.audio.play).toHaveBeenLastCalledWith(expect.objectContaining({ id: "b1" }), expect.objectContaining({ id: "b" }))
    f.tick(1000)
    f.judge("b", "skip")
    expect(f.audio.pause).toHaveBeenCalledOnce()
  })

  it("is null for an unknown artist and sends nothing", () => {
    const f = feed()
    expect(f.c.judge(f.input(), "zzz", "thumbs_up", BUTTON)).toBeNull()
    expect(f.net.calls).toHaveLength(0)
  })
})

describe("undo", () => {
  it("puts the verdict back, reselects the artist and closes the toast; a second Undo does nothing", async () => {
    const f = feed()
    f.judge("a", "skip")
    f.c.undoLast()
    expect(f.feedback.store.get("a")).toBeUndefined()
    expect(f.selected()).toBe("a")
    expect(f.shown.size).toBe(0)
    await flush()
    const sent = f.net.calls.length
    f.c.undoLast()
    await flush()
    expect(f.net.calls).toHaveLength(sent)
  })

  it("lasts exactly as long as its toast: once it closed on its own, Undo does nothing", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.current()!.gone()
    f.c.undoLast()
    expect(f.feedback.store.get("a")).toBe("thumbs_up")
  })

  it("an older toast's Undo cannot undo the newer decision", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    const old = f.current()!
    f.tick(1000)
    f.judge("b", "thumbs_down")
    old.undo!()
    expect(f.feedback.store.get("b")).toBe("thumbs_down")
    expect(f.toast.show).toHaveBeenCalledTimes(2)
    expect(new Set(f.toast.show.mock.calls.map((x) => x[0])).size).toBe(2) // a fresh id per toast
  })

  it("a failed send drops its toast and its Undo (the verdict rolled back)", async () => {
    const f = feed()
    f.judge("a", "thumbs_down")
    await flush()
    f.net.calls[0].resolve(false)
    await flush()
    expect(f.feedback.store.get("a")).toBeUndefined()
    expect(f.shown.size).toBe(0)
    f.c.undoLast()
    await flush()
    expect(f.net.calls).toHaveLength(1)
  })

  it("a failed send leaves a newer decision's toast alone", async () => {
    const f = feed()
    f.judge("a", "thumbs_down")
    f.tick(1000)
    f.judge("b", "thumbs_down")
    await flush()
    f.net.calls[0].resolve(false)
    await flush()
    expect(f.current()?.message).toBe("Less like B")
    f.c.undoLast()
    expect(f.feedback.store.get("b")).toBeUndefined()
  })

  it("dispose (leaving the Feed) closes the toast and drops the Undo", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.c.dispose()
    expect(f.shown.size).toBe(0)
    f.c.undoLast()
    expect(f.feedback.store.get("a")).toBe("thumbs_up")
  })
})

describe("save", () => {
  it("a confirmed save marks the artist seen, so Undo of a later Like only removes the like", async () => {
    const f = feed()
    f.c.save(f.input(), artist("a"))
    expect(f.current()?.message).toBe("Saved A")
    await flush()
    f.net.calls[0].resolve(true)
    await flush()
    f.tick(1000)
    f.judge("a", "thumbs_up")
    await flush()
    f.net.calls[1].resolve(true)
    f.c.undoLast()
    await flush()
    f.net.calls[2].resolve(true)
    await flush()
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`)).toEqual(["POST /api/saves", "POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("Save, Like, Undo before the save answers: Undo only removes the like (the save stamps seen_at)", async () => {
    const f = feed()
    f.c.save(f.input(), artist("a"))
    f.tick(1000)
    f.judge("a", "thumbs_up")
    f.c.undoLast()
    for (let i = 0; i < 6; i++) { await flush(); f.net.calls.forEach((x) => x.resolve(true)) }
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`)).toEqual(["POST /api/saves", "POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("without a save, Undo of a Like also clears seen_at (DELETE dismiss)", async () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    await flush()
    f.net.calls[0].resolve(true)
    f.c.undoLast()
    await flush()
    f.net.calls[1].resolve(true)
    await flush()
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`)).toEqual(["POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up", "DELETE /api/dismiss/a"])
  })

  it("a failed save drops its toast and marks nothing seen", async () => {
    const f = feed()
    f.c.save(f.input(), artist("a"))
    await flush()
    f.net.calls[0].resolve(false)
    await flush()
    expect(f.shown.size).toBe(0)
    // Nothing marked: a Like then Undo clears seen_at again.
    f.tick(1000)
    f.judge("a", "thumbs_up")
    f.c.undoLast()
    for (let i = 0; i < 6; i++) { await flush(); f.net.calls.forEach((x) => x.resolve(true)) }
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`).slice(1)).toEqual(["POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up", "DELETE /api/dismiss/a"])
  })

  it("Like, un-like, Save (fails), Like, Undo: the failed save leaves the mark the un-like set", async () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.tick(1000)
    f.judge("a", "thumbs_up", true) // un-like: DELETE feedback, seen stays
    const drain = async () => { for (let i = 0; i < 6; i++) { await flush(); f.net.calls.forEach((x) => x.resolve(true)) } }
    await drain()
    f.tick(1000)
    f.c.save(f.input(), artist("a"))
    await flush()
    f.net.calls.at(-1)!.resolve(false) // the save fails
    await flush()
    f.tick(1000)
    f.judge("a", "thumbs_up")
    f.c.undoLast()
    await drain()
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`).slice(-2)).toEqual(["POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("Like, Save (in flight), un-like answers, then the save fails, Like, Undo: the un-like's seen_at mark stays", async () => {
    const f = feed()
    const drain = async () => { for (let i = 0; i < 6; i++) { await flush(); f.net.calls.forEach((x) => x.resolve(true)) } }
    f.judge("a", "thumbs_up")
    await drain()
    f.tick(1000)
    f.c.save(f.input(), artist("a"))
    const saveCall = f.net.calls.length
    f.tick(1000)
    f.judge("a", "thumbs_up", true) // un-like: DELETE feedback, seen_at stays
    await flush()
    f.net.calls.find((x) => x.method === "DELETE")!.resolve(true) // the un-like succeeds first
    await flush()
    f.net.calls[saveCall].resolve(false) // then the save fails
    await flush()
    f.tick(1000)
    f.judge("a", "thumbs_up")
    f.c.undoLast()
    await drain()
    expect(f.net.calls.map((x) => `${x.method} ${x.url}`).slice(-2)).toEqual(["POST /api/feedback", "DELETE /api/feedback/a?signal=thumbs_up"])
  })

  it("an unsave says so and marks nothing seen", async () => {
    const f = feed()
    const markSeen = vi.spyOn(f.feedback, "markSeen")
    f.c.save(f.input(), artist("a"))
    await flush()
    f.net.calls[0].resolve(true)
    await flush()
    f.tick(1000)
    f.c.save(f.input(), artist("a"))
    expect(f.current()?.message).toBe("Removed A from Saved")
    await flush()
    f.net.calls[1].resolve(true)
    await flush()
    expect(markSeen).toHaveBeenCalledTimes(1) // the first (save) only
  })
})

describe("double activation", () => {
  it("ignores an advancing decision on another artist within 350ms of one that moved the selection", () => {
    const f = feed()
    f.judge("a", "thumbs_down")
    f.tick(349)
    expect(f.judge("b", "thumbs_down")).toBeNull()
    expect(f.feedback.store.get("b")).toBeUndefined()
    f.tick(1)
    expect(f.judge("b", "thumbs_up")).not.toBeNull() // another control: the same one again is a repeat tap
  })

  it("lets a second decision on the same artist through, but not the same control again", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.tick(10)
    expect(f.judge("a", "thumbs_up")).toBeNull() // a double tap on More would un-like
    f.tick(10)
    expect(f.judge("a", "thumbs_down")).not.toBeNull()
    expect(f.feedback.store.get("a")).toBe("thumbs_down")
  })

  it("an un-like, which leaves the selection in place, starts no window", () => {
    const f = feed()
    f.judge("a", "thumbs_up")
    f.tick(1000)
    f.c.select("a")
    f.judge("a", "thumbs_up") // un-like: selection stays on a
    f.tick(10)
    expect(f.c.judge(f.input(), "b", "thumbs_down", BUTTON)).not.toBeNull()
  })

  it("a non-advancing decision is never blocked; a double tap on Save is", async () => {
    const f = feed()
    f.judge("a", "thumbs_down")
    f.tick(10)
    expect(f.c.judge(f.input(), "c", "thumbs_down", { toggle: true, advance: false })).not.toBeNull()
    f.c.save(f.input(), artist("b"))
    f.tick(10)
    f.c.save(f.input(), artist("b"))
    await flush()
    expect(f.net.calls.filter((x) => x.url === "/api/saves")).toHaveLength(1)
  })
})

describe("playback and hand-over", () => {
  it("the owner is the artist play() was given, so a shared track shows on one card", () => {
    const shared = track("x")
    const f = feed([artist("a", [shared]), artist("b", [track("b1"), shared])])
    f.c.playTrack(f.input(), artist("b", [track("b1"), shared]), 1)
    expect(f.c.nowPlayingId(f.input())).toBe("b")
    expect(f.c.nowPlayingId({ ...f.input(), player: { ...f.player, artistId: "gone" } })).toBeNull()
    expect(f.c.nowPlayingId({ ...f.input(), player: { trackId: null, artistId: null, isPlaying: false } })).toBeNull()
  })

  it("togglePlay and playTrack toggle the loaded track; a track the artist lacks does nothing", () => {
    const f = feed()
    const a = artist("a")
    f.c.togglePlay(f.input(), a)
    expect(f.player).toMatchObject({ trackId: "a1", artistId: "a", isPlaying: true })
    f.c.playTrack(f.input(), a, 0)
    expect(f.player.isPlaying).toBe(false)
    f.c.togglePlay(f.input(), a)
    expect(f.audio.resume).toHaveBeenCalledOnce()
    f.c.playTrack(f.input(), a, 5)
    expect(f.audio.play).toHaveBeenCalledOnce()
    expect(f.audio.pause).toHaveBeenCalledOnce() // the earlier toggle only: playback left alone
    f.c.playTrack(f.input(), a, 1)
    expect(f.player.trackId).toBe("a2")
  })

  it("an artist without a playable track pauses instead", () => {
    const f = feed()
    f.c.togglePlay(f.input(), artist("q", [track("q1", null)]))
    expect(f.audio.pause).toHaveBeenCalledOnce()
  })

  it("scrolling to an artist takes over only while another artist's track plays", () => {
    const f = feed()
    f.c.becomeCurrent(f.input(), "b")
    expect(f.selected()).toBe("b")
    expect(f.audio.play).not.toHaveBeenCalled() // silent: left alone
    f.c.togglePlay(f.input(), artist("a"))
    f.c.becomeCurrent(f.input(), "c")
    expect(f.player).toMatchObject({ trackId: "c1", artistId: "c" })
    f.c.becomeCurrent(f.input(), "c")
    expect(f.audio.play).toHaveBeenCalledTimes(2) // already this artist's
    f.audio.pause()
    f.c.becomeCurrent(f.input(), "b")
    expect(f.audio.play).toHaveBeenCalledTimes(2) // paused: left alone
  })

  it("the end page holds while artists are unrated; a choice off the list falls back to the first undecided", () => {
    const f = feed()
    f.c.becomeCurrent(f.input(), null)
    expect(f.selected()).toBeNull()
    f.c.select("gone")
    expect(f.selected()).toBe("a")
  })
})

describe("selection", () => {
  it("move steps through the visible queue and notifies subscribers", () => {
    const f = feed()
    const heard = vi.fn()
    f.c.subscribe(heard)
    expect(f.c.move(f.input(), 1)).toBe("b")
    expect(f.c.move(f.input(), -1)).toBe("a")
    expect(f.c.move(f.input(), -1)).toBe("a")
    expect(heard).toHaveBeenCalledTimes(2)
  })
})
