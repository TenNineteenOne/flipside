"use client"

import { useRef, useState } from "react"
import { toast } from "sonner"

export interface PlaylistSend {
  url: string | null
  sending: boolean
  send: () => Promise<void>
}

/** POST /api/playlist/send with a one-at-a-time guard; `url` is the playlist's link once there is one. */
export function usePlaylistSend(initialUrl: string | null): PlaylistSend {
  const [url, setUrl] = useState(initialUrl)
  const [sending, setSending] = useState(false)
  const busy = useRef(false)

  async function send() {
    if (busy.current) return
    busy.current = true
    setSending(true)
    try {
      // Up to 60 Spotify searches the first time; the route itself stops at 120s.
      const res = await fetch("/api/playlist/send", { method: "POST", signal: AbortSignal.timeout(125_000) })
      const data = (await res.json().catch(() => ({}))) as { playlistUrl?: string; trackCount?: number; error?: string }
      if (res.ok && data.playlistUrl) {
        setUrl(data.playlistUrl)
        toast.success(`Playlist updated with ${data.trackCount} ${data.trackCount === 1 ? "song" : "songs"}`)
      } else {
        toast.error(data.error ?? "Couldn't update your playlist. Try again.")
      }
    } catch {
      toast.error("Couldn't update your playlist. Try again.")
    } finally {
      busy.current = false
      setSending(false)
    }
  }
  return { url, sending, send }
}

export function PlaylistStrip({ url, sending, send }: PlaylistSend) {
  return (
    <section aria-label="Spotify playlist" className="ev-plist">
      <p className="ev-plist-text">
        <span className="ev-chal-title">Playlist</span>
        <span aria-hidden> · </span>
        {url ? <a href={url} target="_blank" rel="noopener noreferrer">Open in Spotify</a> : "Hear these songs in full"}
      </p>
      <button type="button" className="ev-btn ev-btn-ghost ev-plist-send" aria-disabled={sending || undefined} onClick={() => void send()}>
        {sending ? "Sending…" : "Send playlist now"}
      </button>
    </section>
  )
}
