"use client"

import { useEffect, useRef, useSyncExternalStore } from "react"
import { ExternalLink } from "lucide-react"
import { PlatformIcon } from "@/components/platform-icon"
import { ToggleSwitch } from "@/components/ui/toggle-switch"
import { usePlaylist } from "@/lib/hooks/use-playlist"
import { markOpened } from "@/lib/playlist/opened"
import type { PlaylistState } from "@/lib/playlist/state"

const row: React.CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16 }
const divided: React.CSSProperties = { borderTop: "1px solid var(--border)", paddingTop: 12 }
const wide: React.CSSProperties = { flex: "1 1 200px" } // one above the other on phones

const noSubscribe = () => () => {}

export function PlaylistPanel(initial: PlaylistState) {
  const { url, updatedAt, changed, weekly, setWeekly, sending, justUpdated, send } = usePlaylist(initial)
  const current = !!url && !changed
  // The server doesn't know the user's time zone: the time shows once the browser has taken over.
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false)
  // The button goes away when it's done: keep the keyboard focus on the link.
  const link = useRef<HTMLAnchorElement>(null)
  useEffect(() => {
    if (justUpdated && document.activeElement === document.body) link.current?.focus({ preventScroll: true })
  }, [justUpdated])
  const open = url && (
    <a ref={link} className="btn" style={wide} href={url} target="_blank" rel="noopener noreferrer" onClick={() => markOpened(url, updatedAt)}>
      {current && <PlatformIcon platform="spotify" size={18} color="#1db954" />}
      {current ? "Open playlist" : "Open current playlist"} <ExternalLink size={14} aria-hidden />
    </a>
  )
  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Feed playlist</div>
      <div className="fs-card col gap-12">
        <span className="muted" style={{ fontSize: 13 }}>
          One Spotify playlist made from your Feed, always at the same link. Anyone with the link can open it.
        </span>
        <div className="col gap-12" style={divided}>
          <span>
            <span style={{ display: "block", fontSize: 14, fontWeight: 600 }}>
              {!url ? "No playlist yet" : current ? "Matches your Feed" : "Your Feed has new artists"}
            </span>
            {url && updatedAt && (
              <span className="muted" style={{ fontSize: 13 }}>
                Last updated {hydrated && new Date(updatedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
              </span>
            )}
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {!current && (
              <button type="button" className="btn btn-primary" style={wide} aria-disabled={sending || undefined} onClick={() => !sending && void send()}>
                <PlatformIcon platform="spotify" size={18} />
                {sending ? (url ? "Updating your playlist…" : "Making your playlist…") : url ? "Update playlist" : "Make my Spotify playlist"}
              </button>
            )}
            {open}
          </div>
        </div>
        <div style={{ ...row, ...divided }}>
          <span>
            <span id="weekly-playlist-label" style={{ display: "block", fontSize: 14, fontWeight: 600 }}>Thursday update</span>
            <span className="muted" style={{ fontSize: 13 }}>If you haven&rsquo;t updated since Wednesday&rsquo;s new Feed, we do it early Thursday.</span>
          </span>
          <ToggleSwitch checked={weekly} onChange={setWeekly} aria-labelledby="weekly-playlist-label" />
        </div>
      </div>
    </div>
  )
}
