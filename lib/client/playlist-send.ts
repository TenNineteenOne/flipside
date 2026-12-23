/** What POST /api/playlist/send answers. */
export interface PlaylistSendBody {
  playlistUrl?: string
  updatedAt?: string
  trackCount?: number
  missingArtists?: number
  artistIds?: string[]
  updatesLeft?: number | null
  error?: string
}

export interface PlaylistSendDeps {
  fetchImpl?: typeof fetch
  toast: { error: (message: string) => void }
  /** The session is gone (401): go to sign-in, as the Feed's other requests do. */
  signIn: () => void
}

/**
 * POST /api/playlist/send. Resolves to the answer when it made the playlist, else null after it told
 * the user why (an error toast, or sign-in for a 401). `body` is also passed for a refused answer, so the
 * caller can read `updatesLeft`. Never throws.
 */
export async function postPlaylistSend({ fetchImpl = fetch, toast, signIn }: PlaylistSendDeps, refused?: (body: PlaylistSendBody) => void): Promise<PlaylistSendBody | null> {
  try {
    // The route waits for a Feed that is still filling, then searches Spotify; it stops at 180s.
    const res = await fetchImpl("/api/playlist/send", { method: "POST", signal: AbortSignal.timeout(185_000) })
    if (res.status === 401) {
      signIn()
      return null
    }
    const data = (await res.json().catch(() => ({}))) as PlaylistSendBody
    if (res.ok && data.playlistUrl) return data
    refused?.(data)
    toast.error(data.error ?? "Couldn't update your playlist. Try again.")
  } catch (err) {
    toast.error((err as Error)?.name === "TimeoutError" ? "This is taking a while. Try again in a few minutes." : "Couldn't update your playlist. Try again.")
  }
  return null
}

/** Full reload to sign-in. */
export function goToSignIn() {
  window.location.href = "/sign-in" // eslint-disable-line @next/next/no-location-assign-relative-destination -- a full reload drops the client state of the old session
}
