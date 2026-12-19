import { useEffect, useRef } from "react"
import { ExternalLink } from "lucide-react"
import { PlatformIcon } from "@/components/platform-icon"
import type { PlaylistControls } from "@/lib/hooks/use-playlist"

/** The link to the playlist: in the strip just after an update, and on the Feed's last page. */
export function OpenPlaylist({ url, ref }: { url: string; ref?: React.Ref<HTMLAnchorElement> }) {
  return (
    <a ref={ref} className="ev-btn ev-btn-ghost" href={url} target="_blank" rel="noopener noreferrer">
      <PlatformIcon platform="spotify" size={18} color="#1db954" /> Open playlist <ExternalLink size={14} aria-hidden />
    </a>
  )
}

/**
 * Top of the Feed, only while there is something to do: make the playlist, update it when the Feed
 * has new artists, or open it right after that. Making it the first time also turns the Thursday
 * update on, so the link keeps up (Settings turns it off).
 */
export function PlaylistStrip({ url, weekly, setWeekly, sending, changed, justUpdated, onSend, waiting }: Omit<PlaylistControls, "send"> & {
  onSend: () => void
  /** A new batch is on its way: an update now would miss it. */
  waiting: boolean
}) {
  // The button turns into a link when the playlist is ready: keep the keyboard focus on it.
  const link = useRef<HTMLAnchorElement>(null)
  const clicked = useRef(false)
  useEffect(() => {
    if (justUpdated && clicked.current && document.activeElement === document.body) link.current?.focus()
  }, [justUpdated, changed, sending])
  if (url && !sending && !changed && !justUpdated) return null
  function run() {
    if (sending || waiting) return
    clicked.current = true
    if (!url && !weekly) setWeekly(true)
    onSend()
  }
  return (
    <div className="ev-plist">
      {url && !sending && !changed ? (
        <OpenPlaylist url={url} ref={link} />
      ) : (
        <button type="button" className="ev-btn ev-btn-primary" aria-disabled={sending || waiting || undefined} onClick={run}>
          <PlatformIcon platform="spotify" size={18} />
          {sending ? (url ? "Updating your playlist…" : "Making your playlist…") : url ? "Update playlist" : "Make my Spotify playlist"}
        </button>
      )}
    </div>
  )
}
