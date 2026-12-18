"use client"

import { useRef, useState } from "react"
import { toast } from "sonner"
import type { PlaylistState } from "@/lib/playlist/state"
import { patchSettings } from "@/lib/settings/patch-settings"

export function PlaylistPanel({ url, weekly: initialWeekly, updatedAt }: PlaylistState) {
  const [weekly, setWeekly] = useState(initialWeekly)
  // Saves run one at a time in tap order, as in platform-panel; only the newest failure rolls back.
  const saves = useRef({ chain: Promise.resolve(), latest: 0, confirmed: initialWeekly })

  function change(next: boolean) {
    setWeekly(next)
    const s = saves.current
    const id = ++s.latest
    s.chain = s.chain.then(() => patchSettings({ weeklyPlaylist: next })).then(
      () => { s.confirmed = next },
      () => {
        if (id === s.latest) setWeekly(s.confirmed)
        toast.error("Failed to save weekly playlist")
      },
    )
  }

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Spotify playlist</div>
      <div className="fs-card col gap-12">
        <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, minHeight: 44, cursor: "pointer" }}>
          <span>
            <span style={{ display: "block", fontSize: 14, fontWeight: 600 }}>Update it every Friday</span>
            <span className="muted" style={{ fontSize: 13 }}>Replaces the songs with your newest Feed artists.</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            checked={weekly}
            onChange={(e) => change(e.target.checked)}
            style={{ width: 22, height: 22, flexShrink: 0, accentColor: "var(--accent)" }}
          />
        </label>
        {url && updatedAt ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
            {/* The server renders in UTC, the browser in the user's zone. */}
            <span className="muted" style={{ fontSize: 13 }} suppressHydrationWarning>
              Last updated {new Date(updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
            </span>
            <a className="btn btn-sm" href={url} target="_blank" rel="noopener noreferrer">Open in Spotify</a>
          </div>
        ) : (
          <span className="muted" style={{ fontSize: 13 }}>No playlist yet. Make one with Send playlist now on your Feed.</span>
        )}
        <span className="muted" style={{ fontSize: 12 }}>Save it once in Spotify and it keeps updating. Anyone with the link can open it.</span>
      </div>
    </div>
  )
}
