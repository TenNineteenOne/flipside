// Runs before every *.check.ts file. Refuses to start unless the database is the verify stack's own
// (127.0.0.1 or localhost, at the port `fv test` exports as FV_API_PORT): these checks write and delete rows.
import { afterAll, vi } from "vitest"

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""
const port = process.env.FV_API_PORT ?? ""
const own = !!port && [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(url.replace(/\/$/, ""))
if (!own || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("refusing to run: NEXT_PUBLIC_SUPABASE_URL is not the verify stack's own database (run these through `fv test`)")
}

// Product code adds days in local time, so the records only hold in one zone. Vercel runs in UTC; `fv test` sets it.
if (process.env.TZ !== "UTC") throw new Error(`refusing to run: TZ is "${process.env.TZ ?? ""}", not UTC (run these through \`fv test\`)`)

// The real database and routes; only what the sandbox can't reach is faked (see check-kit.ts).
vi.mock("@/lib/supabase/server", async () => ({ createServiceClient: (await import("./check-kit")).countingClient }))
vi.mock("@/lib/auth", async () => ({ safeAuth: async () => (await import("./check-kit")).kit.session() }))
// check-kit imports next/server itself, so this factory must not import check-kit: the callbacks go to a global.
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (fn: () => Promise<void>) => void ((globalThis as { __fvAfter?: unknown[] }).__fvAfter ??= []).push(fn),
}))
vi.mock("next/cache", () => ({ revalidatePath: () => {} }))
vi.mock("@/lib/lastfm", async () => ({ lastfm: (await import("./check-kit")).kit.lastfm }))
vi.mock("@/lib/music-provider/itunes", async () => ({ searchTracksByArtist: (await import("./check-kit")).kit.itunesAnswer }))
vi.mock("@/lib/music-provider/deezer", async () => ({ searchDeezerTracksByArtist: (await import("./check-kit")).kit.deezerAnswer }))
vi.mock("@/lib/feed/artist-pictures", async (orig) => ({
  ...(await orig<typeof import("@/lib/feed/artist-pictures")>()),
  fillArtistPictures: async () => new Map(),
  backfillArtistPictures: async () => {},
}))
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: async () => "#336699" }))
vi.mock("@/lib/history/pull", () => ({ refreshStaleHistories: async () => 0, pullHistory: async () => ({ at: null, count: 0, error: null, finish: async () => {} }) }))

// A `finish()` that rejects or never ends, on demand (kit.finishFails, kit.finishHangs, kit.finishHook): the engine itself is the real one.
vi.mock("@/lib/recommendation/engine", async (orig) => {
  const real = await orig<typeof import("@/lib/recommendation/engine")>()
  const { kit } = await import("./check-kit")
  return {
    ...real,
    buildRecommendations: async (...args: Parameters<typeof real.buildRecommendations>) => {
      const built = await real.buildRecommendations(...args)
      return { ...built, finish: async (signal?: AbortSignal) => { if (kit.finishFails) throw new Error("finish failed (injected)"); if (kit.finishHangs) return new Promise<void>(() => {}); if (kit.finishHook) return kit.finishHook(signal, () => built.finish(signal)); return built.finish(signal) } }
    },
  }
})
// The weekly playlist job: Spotify is "configured", and assembling a playlist only counts the cards it was given.
vi.mock("@/lib/spotify/owner", () => ({ isPlaylistConfigured: () => true, getOwnerToken: async () => "token", spotifyApi: async () => ({}), SpotifyError: class extends Error {} }))
vi.mock("@/lib/playlist/assemble", async (orig) => ({
  ...(await orig<typeof import("@/lib/playlist/assemble")>()),
  assemblePlaylist: async (_s: unknown, _u: string, feed?: { cards: unknown[] }) => {
    ;(await import("./check-kit")).kit.assembled.push(feed?.cards.length ?? -1)
    return { ok: true, playlistUrl: "https://example.com/p", trackCount: 0, missingArtists: 0, artistIds: [] }
  },
}))
// mb-backfill: MusicBrainz finds nothing; the check reads the order it was asked in.
vi.mock("@/lib/artist-identity/musicbrainz", async (orig) => ({
  ...(await orig<typeof import("@/lib/artist-identity/musicbrainz")>()),
  lookupArtistMbid: async (name: string) => {
    ;(await import("./check-kit")).kit.mbLookups.push(name)
    return { ok: true, value: null }
  },
  lookupArtistExternalIds: async () => ({ ok: true, value: {} }),
}))

afterAll(async () => (await import("./check-kit")).assertNoOrphanedRecords())
