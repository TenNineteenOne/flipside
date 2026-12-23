import type { MusicPlatform } from "@/lib/music-links"
import type { SourceStatus } from "@/lib/history/source-status"

/** Username formats PATCH /api/settings accepts — shared so onboarding can block a submit the server would 400. */
export const LASTFM_USERNAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,24}$/
/** Not only dots: "." and ".." would be read as path segments of stats.fm's /users/<name>/top/artists (#352). */
export const STATSFM_USERNAME_RE = /^(?!\.+$)[a-zA-Z0-9._-]{1,30}$/

/** Every key PATCH /api/settings accepts (see app/api/settings/route.ts). */
export interface SettingsPatch {
  /** "How famous?" stop, integer 0–4 (lib/settings/fame.ts). */
  fameLevel?: number
  lastfmUsername?: string
  statsfmUsername?: string
  selectedGenres?: string[]
  preferredMusicPlatform?: MusicPlatform
  onboardingCompleted?: boolean
  /** Refresh the Spotify playlist every Thursday. */
  weeklyPlaylist?: boolean
}

/**
 * PATCH /api/settings rejects the WHOLE patch when selectedGenres is longer
 * than this (app/api/settings/route.ts) — onboarding would lose its
 * completion stamp, platform and Last.fm with it. Pickers cap here.
 */
export const MAX_SELECTED_GENRES = 50

/** The server answered non-2xx. `message` is the server's error text, or "Failed to save". */
export class SettingsSaveError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = "SettingsSaveError"
  }
}

/** `history`: how the first pull went for each username in the patch; absent while it is still running. */
export interface PatchResult {
  history?: { lastfm?: SourceStatus; statsfm?: SourceStatus }
}

/**
 * The one client writer for user settings: PATCH /api/settings.
 *
 * Rejects with `SettingsSaveError` when the server answers non-2xx; a network
 * failure rejects with fetch's own error, so callers can tell the two apart.
 * `keepalive`: the request outlives the page (sent while leaving it).
 */
export async function patchSettings(
  payload: SettingsPatch,
  opts: { keepalive?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<PatchResult> {
  const res = await (opts.fetchImpl ?? fetch)("/api/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    keepalive: opts.keepalive,
  })
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new SettingsSaveError((data as { error?: string }).error ?? "Failed to save", res.status)
  }
  return (await res.json().catch(() => ({}))) as PatchResult
}
