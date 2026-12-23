/**
 * The three Feed layouts as HTML, compared with recorded/*.html (#288, step V-1). The recordings are what the
 * layouts draw TODAY: moving code between their files must leave every byte alone. With the same HTML and an
 * untouched feed.css the pixels are the same too.
 *
 * Real: the layouts, useFeedTriage, the end state, the player bar. Stand-ins: the feedback hook (its signals are
 * given), the player's state, and the shell slots, which are portals and so draw nothing on the server: they are
 * drawn in place here as <div data-slot>, or the phone's whole top bar would go unrecorded.
 * What a click does is not in HTML: see the journeys feed-phone, feed-tablet, feed-keys and feed-offline.
 *
 * FV_RECORD=1 npx vitest run components/feed/feed-recorded.test.tsx   writes them again; read the diff.
 * Recorded although it looks wrong (design A2): V2 only desktop has the aria-live line; V3 "N of M left" is a label
 * on a plain div, on desktop only; V4 the tablet list has no "Saved" mark.
 */
import fs from "node:fs"
import path from "node:path"
import { afterAll, describe, expect, it, vi } from "vitest"
import { renderToString } from "react-dom/server"

const given = vi.hoisted(() => ({ signals: new Map<string, string>() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))
vi.mock("@/lib/hooks/use-artist-signals", () => ({
  useArtistSignals: (o?: { initialSavedIds?: string[] }) => ({
    signals: given.signals, savedIds: new Set(o?.initialSavedIds), setSignal: vi.fn(), restore: vi.fn(), toggleSave: vi.fn(),
  }),
}))
vi.mock("@/components/shell/shell-context", () => ({
  ShellSlot: ({ name, children }: { name: string; children: React.ReactNode }) => <div data-slot={name}>{children}</div>,
}))

import { AudioContext, AudioProvider } from "@/lib/audio-context"
import { useFeedTriage } from "@/lib/hooks/use-feed-triage"
import type { CardArtist } from "@/lib/cards/card-artist"
import type { MusicPlatform } from "@/lib/music-links"
import type { Track } from "@/lib/music-provider/types"
import { FeedDesktop } from "./feed-desktop"
import { FeedSnap } from "./feed-snap"
import { FeedTablet } from "./feed-tablet"

const LAYOUTS = { desktop: FeedDesktop, tablet: FeedTablet, phone: FeedSnap }
type Layout = keyof typeof LAYOUTS

const track = (id: string, over: Partial<Track> = {}): Track => ({
  id, spotifyTrackId: null, name: `Song ${id}`, previewUrl: `https://audio.example.com/${id}.m4a`, durationMs: 200_000,
  albumName: `Album ${id}`, albumImageUrl: `https://is1-ssl.mzstatic.com/image/${id}/600x600bb.jpg`, source: "itunes", ...over,
})
const artist = (id: string, name: string, over: Partial<CardArtist> = {}): CardArtist => ({
  id, name, spotifyId: null, genres: ["dub", "kraut"], imageUrl: `https://is1-ssl.mzstatic.com/image/${id}/600x600bb.jpg`, popularity: 40,
  artistColor: null, why: { sourceArtists: ["Khruangbin"], genres: [] }, topTracks: [track(`${id}1`), track(`${id}2`), track(`${id}3`)], ...over,
})
/** Six cards that between them show every kind of why line, track list, artwork and colour. */
const ARTISTS = [
  artist("a", "Yin Yin", { spotifyId: "sp-a", artistColor: "#1e90ff" }),
  artist("b", "Altın Gün", {
    why: { sourceArtists: ["Can", "Neu!"], genres: [], played: true },
    topTracks: [track("b0", { previewUrl: null }), track("b1", { durationMs: 0 }), track("b2", { durationMs: 3_661_000 }), track("b3"), track("b4"), track("b5")],
  }),
  artist("c", "“Glass” Beams", { why: { sourceArtists: ["Can", "Neu!", "Faust"], genres: ["rock"] }, topTracks: [track("c1")], popularity: 0 }),
  artist("d", "Dungen", { why: { sourceArtists: [], genres: ["psych", "prog"] }, genres: ["psych"], artistColor: "not a colour" }),
  artist("e", "Ex:Re", { why: { sourceArtists: [], genres: [] }, genres: [], imageUrl: null, topTracks: [track("e1"), track("e2")] }),
  artist("f", "Far One", { why: { sourceArtists: ["Khruangbin"], genres: [], outsideUsual: "zouk" }, genres: ["zouk", "kompa", "cadence"], popularity: 100 }),
]
const THREE = ARTISTS.slice(0, 3)
/** Neither the artist nor its first track has a picture: the letter panel. */
const NO_ART = [
  artist("g", "zola jesus", { imageUrl: null, topTracks: [track("g1", { albumImageUrl: null }), track("g2")] }),
  artist("h", "Ħ.O.W.L.", { imageUrl: "", topTracks: [track("h1", { albumImageUrl: null })], artistColor: "#ffffff" }),
]

interface State {
  artists?: CardArtist[]
  signals?: Record<string, "thumbs_up" | "thumbs_down" | "skip">
  saved?: string[]
  /** The selected artist; null = the end page. Default: what the hook selects. */
  selected?: string | null
  generating?: boolean
  /** The track in the player: [artist, index]. */
  loaded?: [string, number]
  playing?: boolean
  platform?: MusicPlatform
  /** Also pass the challenge strip, the playlist strip and the playlist link. */
  extras?: boolean
}

function Feed({ layout, s }: { layout: Layout; s: State }) {
  const triage = useFeedTriage(s.artists ?? ARTISTS, s.platform ?? "spotify", s.saved)
  const View = LAYOUTS[layout]
  return (
    <View
      triage={s.selected === undefined ? triage : { ...triage, selectedId: s.selected, selected: s.selected ? triage.byId.get(s.selected)! : null }}
      onLoadMore={() => {}}
      generating={s.generating ?? false}
      {...(s.extras && { challenge: <i>challenge</i>, playlist: <i>playlist</i>, playlistLink: <i>playlist link</i> })}
    />
  )
}

function render(layout: Layout, s: State): string {
  given.signals = new Map(Object.entries(s.signals ?? {}))
  const owner = s.loaded && (s.artists ?? ARTISTS).find((a) => a.id === s.loaded![0])!
  const audio = {
    currentTrack: owner ? owner.topTracks[s.loaded![1]] : null, artistId: owner?.id ?? null, artistName: owner?.name ?? "", artistImageUrl: owner?.imageUrl ?? null,
    artistColor: owner ? "#336699" : null, isPlaying: s.playing ?? false, play: vi.fn(), pause: vi.fn(), resume: vi.fn(), stop: vi.fn(),
  }
  const html = renderToString(
    <AudioProvider><AudioContext.Provider value={audio}><Feed layout={layout} s={s} /></AudioContext.Provider></AudioProvider>,
  )
  // Icons keep their name and attributes, not lucide's drawing; a line per tag, so a diff is readable.
  return html.replaceAll("<!-- -->", "").replace(/(<svg[^>]* class="lucide [^>]*>).*?<\/svg>/g, "$1</svg>").replaceAll("><", ">\n<") + "\n"
}
/** Only the selected artist's card, for the layouts that show one at a time. */
const card = (html: string) => {
  const cards = html.match(/<article [\s\S]*?<\/article>/g) ?? []
  expect(cards).toHaveLength(1)
  return cards[0] + "\n"
}

const RATED = { a: "thumbs_up", b: "thumbs_down", c: "skip" } as const
const ALL_LIKED = Object.fromEntries(ARTISTS.map((a) => [a.id, "thumbs_up" as const]))
const STATES: Record<string, State> = {
  fresh: {},
  "mixed ratings and a save": { signals: { ...RATED, d: "thumbs_up" }, saved: ["d", "e"], extras: true, platform: "apple_music" },
  end: { signals: { ...RATED, d: "thumbs_up", e: "skip", f: "skip" }, saved: ["f"], extras: true },
  "end, more liked than it pictures": { signals: ALL_LIKED },
  "end, nothing liked": { artists: THREE, signals: { a: "skip", b: "skip", c: "thumbs_down" } },
  "end page with artists unrated": { signals: RATED, selected: null },
  "no artists": { artists: [] },
  generating: { generating: true, artists: THREE },
  "generating at the end": { generating: true, artists: THREE, signals: RATED },
  "no artwork": { artists: NO_ART },
  "outside your usual": { artists: [ARTISTS[5], ARTISTS[0]] },
  "one left": { artists: THREE, signals: { a: "thumbs_up", c: "skip" } },
  playing: { artists: THREE, loaded: ["a", 1], playing: true },
  paused: { artists: THREE, loaded: ["a", 1] },
  "another artist playing": { artists: THREE, signals: { a: "thumbs_up" }, loaded: ["a", 0], playing: true },
  "playing at the end": { artists: THREE, signals: RATED, loaded: ["a", 0], playing: true },
}

const DIR = path.join(__dirname, "recorded")
const compared = new Set<string>()
function recorded(name: string, html: string) {
  const file = `${name.replace(/[^a-z]+/g, "-")}.html`
  compared.add(file)
  if (process.env.FV_RECORD === "1") {
    fs.mkdirSync(DIR, { recursive: true })
    return fs.writeFileSync(path.join(DIR, file), html)
  }
  expect(fs.existsSync(path.join(DIR, file)), `no recording ${file} (run with FV_RECORD=1)`).toBe(true)
  expect(html).toBe(fs.readFileSync(path.join(DIR, file), "utf8"))
}

describe.each(Object.keys(LAYOUTS) as Layout[])("%s", (layout) => {
  it.each(Object.keys(STATES))("%s", (name) => recorded(`${layout} ${name}`, render(layout, STATES[name])))

  // The phone draws every card at once, so "fresh" and "mixed ratings and a save" hold them all already.
  if (layout === "phone") return
  it("every card, selected in turn", () => recorded(`${layout} cards`, ARTISTS.map((a) => card(render(layout, { selected: a.id }))).join("")))
  it("rated and saved cards, selected again", () =>
    recorded(`${layout} cards rated`, ["a", "b", "c", "d"].map((id) => card(render(layout, { selected: id, signals: RATED, saved: ["a", "d"], platform: "youtube_music" }))).join("")))
})

it("the recordings are all compared, and no two are the same", (t) => {
  if (t.task.file.tasks.some((s) => s.mode === "skip")) return // a partial run (-t) can't tell
  const files = fs.readdirSync(DIR).sort()
  expect(files).toEqual([...compared].sort())
  expect(new Set(files.map((f) => fs.readFileSync(path.join(DIR, f), "utf8"))).size).toBe(files.length)
})

// Never reached: the server, the poller and Regenerate all drop a card without a playable preview, so no layout ever
// gets one. If one did, it would say so and fetch nothing (V-2 removed the on-demand fetch, #288).
describe("a card without a playable preview (impossible)", () => {
  const line = (layout: Layout, topTracks: Track[]) => /<p class="ev-tracks-empty">([^<]*)</.exec(render(layout, { artists: [artist("z", "Zed", { topTracks })] }))?.[1]
  it.each(Object.keys(LAYOUTS) as Layout[])("%s: no tracks at all read No preview available", (layout) => expect(line(layout, [])).toBe("No preview available"))
  it.each(Object.keys(LAYOUTS) as Layout[])("%s: tracks without a preview read No preview available", (layout) =>
    expect(line(layout, [track("z1", { previewUrl: null })])).toBe("No preview available"))
})

afterAll(() => { given.signals = new Map() })
