// Runs before every *.check.ts file. Refuses to start unless the database is the verify stack's own
// (127.0.0.1 or localhost, at the port `fv test` exports as FV_API_PORT): these checks write and delete rows.
import { vi } from "vitest"

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""
const port = process.env.FV_API_PORT ?? ""
const own = !!port && [`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(url.replace(/\/$/, ""))
if (!own || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("refusing to run: NEXT_PUBLIC_SUPABASE_URL is not the verify stack's own database (run these through `fv test`)")
}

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
vi.mock("@/lib/music-provider/deezer", () => ({ searchDeezerTracksByArtist: async () => [] }))
vi.mock("@/lib/feed/artist-pictures", () => ({
  fillArtistPictures: async () => new Map(),
  backfillArtistPictures: async () => {},
}))
vi.mock("@/lib/colour-extraction", () => ({ extractArtistColor: async () => "#336699" }))
vi.mock("@/lib/history/pull", () => ({ refreshStaleHistories: async () => 0, pullHistory: async () => ({ at: null, count: 0, error: null, finish: async () => {} }) }))
