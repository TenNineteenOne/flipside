// The nightly colour backlog read against the real PostgREST: its filter, its order and the wrap past a pinned start.
import { afterAll, expect, it, vi } from "vitest"
import { admin } from "@/lib/feed-queue/check-kit"
import { NO_COLOUR } from "@/lib/color-utils"

const { readColourBacklog } = await vi.importActual<typeof import("./artist-pictures")>("./artist-pictures")

// Ids at both ends of the uuid order, so the start sits between them and nothing else in the table sorts past either.
const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`
const HIGH = "fffffff9"
const LOW = "00000000"
const START = "fffffff8-0000-4000-8000-000000000000"
const IMG = "https://i.scdn.co/check"
const rows = [
  { id: id(HIGH, 1), key: "high null", image_url: IMG, artist_color: null },
  { id: id(HIGH, 2), key: "high fallback", image_url: IMG, artist_color: NO_COLOUR },
  { id: id(HIGH, 3), key: "high coloured", image_url: IMG, artist_color: "#112233" },
  { id: id(HIGH, 4), key: "high no image", image_url: null, artist_color: null },
  { id: id(LOW, 1), key: "low null", image_url: IMG, artist_color: null },
  { id: id(LOW, 2), key: "low fallback", image_url: IMG, artist_color: NO_COLOUR },
  { id: id(LOW, 3), key: "low coloured", image_url: IMG, artist_color: "#112233" },
  { id: id(LOW, 4), key: "low no image", image_url: null, artist_color: null },
]
const ours = new Map(rows.map((r) => [r.id, r.key]))

afterAll(async () => {
  await admin.from("artists").delete().in("id", [...ours.keys()])
})

it("the colour backlog read takes null and fallback colours with a picture, from the start and wrapping past it", async () => {
  const { error } = await admin.from("artists").insert(rows.map(({ key, ...r }) => ({ ...r, name: `backlog-${key}`, name_lower: `backlog-${key}` })))
  expect(error).toBeNull()
  const got = (await readColourBacklog(admin, START)).filter((r) => ours.has(r.id)).map((r) => ours.get(r.id))
  // The rows at or after the start come first, then the read wraps to the lowest ids.
  expect(got).toEqual(["high null", "high fallback", "low null", "low fallback"])
})
