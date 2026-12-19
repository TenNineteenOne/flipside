"use client"

import { useRef, useState } from "react"
import { toast } from "sonner"
import type { PlaylistState } from "@/lib/playlist/state"
import { patchSettings } from "@/lib/settings/patch-settings"

export interface PlaylistControls extends PlaylistState {
  setWeekly: (next: boolean) => void
  sending: boolean
  send: () => Promise<void>
}

/**
 * The Thursday switch and Send playlist now, shared by the Feed strip and the Settings panel.
 * The two are independent: neither one's request ever blocks the other.
 */
export function usePlaylist(initial: PlaylistState | null): PlaylistControls {
  const [weekly, showWeekly] = useState(initial?.weekly ?? false)
  // Saves run one at a time in tap order, as in platform-panel; only the newest failure rolls back.
  const saves = useRef({ chain: Promise.resolve(), latest: 0, confirmed: weekly })
  function setWeekly(next: boolean) {
    showWeekly(next)
    const s = saves.current
    const id = ++s.latest
    s.chain = s.chain.then(() => patchSettings({ weeklyPlaylist: next })).then(
      () => {
        s.confirmed = next
        if (id === s.latest) toast.success(next ? "Your playlist will update every Thursday" : "Thursday updates are off")
      },
      () => {
        if (id !== s.latest) return
        showWeekly(s.confirmed)
        toast.error("Couldn't save the Thursday update. Try again.")
      },
    )
  }

  const [made, setMade] = useState({ url: initial?.url ?? null, updatedAt: initial?.updatedAt ?? null })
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
        setMade({ url: data.playlistUrl, updatedAt: new Date().toISOString() })
        toast.success(`Playlist updated with ${data.trackCount} ${data.trackCount === 1 ? "song" : "songs"}`)
      } else {
        toast.error(data.error ?? "Couldn't update your playlist. Try again.")
      }
    } catch (err) {
      toast.error((err as Error)?.name === "TimeoutError" ? "This is taking a while. Try again in a few minutes." : "Couldn't update your playlist. Try again.")
    } finally {
      busy.current = false
      setSending(false)
    }
  }

  return { ...made, weekly, setWeekly, sending, send }
}
