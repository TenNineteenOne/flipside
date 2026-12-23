import { useEffect, useRef } from "react"
import { ExternalLink } from "lucide-react"
import { PlatformIcon } from "@/components/platform-icon"
import type { PlaylistControls } from "@/lib/hooks/use-playlist"
import { markOpened, useUnopened } from "@/lib/playlist/opened"

/** The link to the playlist: in the strip until it has been opened, and on the Feed's last page. */
export function OpenPlaylist({ url, updatedAt, ref }: { url: string; updatedAt: string | null; ref?: React.Ref<HTMLAnchorElement> }) {
  return (
    <a ref={ref} className="ev-btn ev-btn-ghost" href={url} target="_blank" rel="noopener noreferrer" onClick={() => markOpened(url, updatedAt)}>
      <PlatformIcon platform="spotify" size={18} color="#1db954" /> Open playlist <ExternalLink size={14} aria-hidden />
    </a>
  )
}

/** The first Make turns the Thursday update on only once the playlist exists; a failed Make leaves it off (#237). */
export async function pressMake({ url, weekly, setWeekly, onSend }: { url: string | null; weekly: boolean; setWeekly: (next: boolean) => void; onSend: () => Promise<boolean> }) {
  if ((await onSend()) && !url && !weekly) setWeekly(true)
}

/**
 * Top of the Feed, only while there is something to do: make the playlist, update it when the Feed
 * has new artists, or open it. Open stays, across visits, until it has been pressed once after each
 * update. Making it the first time also turns the Thursday
 * update on once it is made, so the link keeps up (Settings turns it off).
 */
export function PlaylistStrip({ url, updatedAt, weekly, setWeekly, sending, changed, justUpdated, onSend, waiting }: Omit<PlaylistControls, "send"> & {
  onSend: () => Promise<boolean>
  /** A new batch is on its way: an update now would miss it. */
  waiting: boolean
}) {
  // The button turns into a link when the playlist is ready: keep the keyboard focus on it.
  const link = useRef<HTMLAnchorElement>(null)
  const clicked = useRef(false)
  useEffect(() => {
    if (justUpdated && clicked.current && document.activeElement === document.body) link.current?.focus()
  }, [justUpdated, changed, sending])
  const unopened = useUnopened(url, updatedAt)
  if (url && !sending && !changed && !unopened) return null
  function run() {
    if (sending || waiting) return
    clicked.current = true
    void pressMake({ url, weekly, setWeekly, onSend })
  }
  return (
    <div className="ev-plist">
      {(!url || sending || changed) && (
        <button type="button" className="ev-btn ev-btn-primary" aria-disabled={sending || waiting || undefined} onClick={run}>
          <PlatformIcon platform="spotify" size={18} />
          {sending ? (url ? "Updating your playlist…" : "Making your playlist…") : url ? "Update playlist" : "Make my Spotify playlist"}
        </button>
      )}
      {url && !sending && unopened && <OpenPlaylist url={url} updatedAt={updatedAt} ref={link} />}
    </div>
  )
}
