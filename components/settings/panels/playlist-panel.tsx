"use client"

import { ToggleSwitch } from "@/components/ui/toggle-switch"
import { usePlaylist } from "@/lib/hooks/use-playlist"
import type { PlaylistState } from "@/lib/playlist/state"

const row: React.CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }
const divided: React.CSSProperties = { borderTop: "1px solid var(--border)", paddingTop: 12 }

export function PlaylistPanel(initial: PlaylistState) {
  const { url, updatedAt, weekly, setWeekly, sending, send } = usePlaylist(initial)
  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Weekly Feed playlist</div>
      <div className="fs-card col gap-12">
        <span className="muted" style={{ fontSize: 13 }}>
          One Spotify playlist made from your Feed, always at the same link. Save it once in Spotify and it keeps updating. Anyone with the link can open it.
        </span>
        <div style={{ ...row, ...divided }}>
          <span>
            <span id="weekly-playlist-label" style={{ display: "block", fontSize: 14, fontWeight: 600 }}>Thursday update</span>
            <span className="muted" style={{ fontSize: 13 }}>Your Feed refreshes on Wednesday, and its songs replace the old ones early Thursday.</span>
          </span>
          <ToggleSwitch checked={weekly} onChange={setWeekly} aria-labelledby="weekly-playlist-label" />
        </div>
        <div style={{ ...row, ...divided, flexWrap: "wrap" }}>
          <span style={{ flex: "1 1 200px" }}>
            <span style={{ display: "block", fontSize: 14, fontWeight: 600 }}>Send now</span>
            <span className="muted" style={{ fontSize: 13 }}>Updates it from your current Feed. Does not turn Thursday updates on or off.</span>
          </span>
          <button type="button" className="btn btn-primary btn-sm" aria-disabled={sending || undefined} onClick={() => void send()}>
            {sending ? "Sending…" : "Send playlist now"}
          </button>
        </div>
        {url && updatedAt && (
          <div style={{ ...row, ...divided, flexWrap: "wrap" }}>
            {/* The server renders in UTC, the browser in the user's zone. */}
            <span className="muted" style={{ fontSize: 13 }} suppressHydrationWarning>
              Last updated {new Date(updatedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
            </span>
            <a className="btn btn-sm" style={{ whiteSpace: "nowrap" }} href={url} target="_blank" rel="noopener noreferrer">Open your playlist</a>
          </div>
        )}
      </div>
    </div>
  )
}
