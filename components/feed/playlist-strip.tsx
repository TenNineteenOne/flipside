import { useEffect, useRef } from "react"
import { ExternalLink } from "lucide-react"
import type { PlaylistControls } from "@/lib/hooks/use-playlist"

/**
 * Top of the Feed: one button that opens the user's Spotify playlist. The first time it makes
 * the playlist and turns the Thursday update on, so the link keeps up (Settings turns it off).
 */
export function PlaylistStrip({ url, weekly, setWeekly, sending, send }: PlaylistControls) {
  // The button turns into a link when the playlist is ready: keep the keyboard focus on it.
  const link = useRef<HTMLAnchorElement>(null)
  const clicked = useRef(false)
  useEffect(() => {
    if (url && clicked.current && document.activeElement === document.body) link.current?.focus()
  }, [url])
  function make() {
    if (sending) return
    clicked.current = true
    if (!weekly) setWeekly(true)
    void send()
  }
  return (
    <div className="ev-plist">
      {url ? (
        <a ref={link} className="ev-btn ev-btn-primary" href={url} target="_blank" rel="noopener noreferrer">
          Open your Spotify playlist <ExternalLink size={14} aria-hidden />
        </a>
      ) : (
        <button type="button" className="ev-btn ev-btn-primary" aria-disabled={sending || undefined} onClick={make}>
          {sending ? "Making your playlist…" : "Make my Spotify playlist"}
        </button>
      )}
    </div>
  )
}
