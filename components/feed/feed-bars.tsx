"use client"

// The top bar and the player bar of the phone (Snap) and tablet feeds, apart from feed-snap.tsx so the
// tablet's chunk doesn't carry the phone's scroller.
import "./feed.css"
import { useSyncExternalStore } from "react"
import { RefreshCw } from "lucide-react"
import { Segments } from "@/components/feed/feed-parts"
import { MiniPlayer, useSuppressFloatingPlayer } from "@/components/player/mini-player"
import { ShellSlot } from "@/components/shell/shell-context"
import { useAudio } from "@/lib/audio-context"
import type { FeedTriage } from "@/lib/hooks/use-feed-triage"

/** Too short for the cards' preview rows at any width (feed.css hides them): keep in step with the ev-page rules there. */
const NO_ROWS = "(height < 400px)"
const subscribeNoRows = (cb: () => void) => {
  const m = matchMedia(NO_ROWS)
  m.addEventListener("change", cb)
  return () => m.removeEventListener("change", cb)
}

/**
 * The segment strip and Load more in the shell top bar. Phones: wordmark, strip, Load more, avatar in
 * one row. Tablets: Regenerate in the bar, the strip as its second row. Load more is a regenerate icon
 * below 600px wide ("Regenerate" text from 600px); aria-disabled (focus stays) while generating, like
 * LoadMore, with the icon spinning.
 */
export function TopBarProgress({ triage, onLoadMore, generating, phone = false }: {
  triage: FeedTriage; onLoadMore: () => void; generating: boolean; phone?: boolean
}) {
  const strip = (
    <ol className="ev-feed ev-m-strip" aria-hidden>
      <Segments triage={triage} />
    </ol>
  )
  const more = (
    <button
      type="button"
      className="ev-btn ev-regen ev-m-more"
      onClick={generating ? undefined : onLoadMore}
      aria-disabled={generating || undefined}
      aria-label={generating ? "Generating…" : "Regenerate"}
    >
      <RefreshCw size={18} strokeWidth={2} aria-hidden />
      <span className="ev-m-more-text" aria-hidden>{generating ? "Generating…" : "Regenerate"}</span>
    </button>
  )
  if (phone) return <ShellSlot name="top"><span className="ev-feed ev-m-topbar" data-phone>{strip}{more}</span></ShellSlot>
  return (
    <>
      <ShellSlot name="top"><span className="ev-feed ev-m-topbar">{more}</span></ShellSlot>
      <ShellSlot name="topSub">{strip}</ShellSlot>
    </>
  )
}

/**
 * The small player bar, shown while the loaded track (playing or paused) is not the selected
 * artist's, or the page is too short for preview rows (phones in landscape: the bar is then the
 * only pause control); the floating pill stays hidden while these feeds are mounted.
 */
export function PlayerBar({ triage }: { triage: FeedTriage }) {
  useSuppressFloatingPlayer()
  const noRows = useSyncExternalStore(subscribeNoRows, () => matchMedia(NO_ROWS).matches, () => false)
  const show = !!useAudio().currentTrack && (noRows || triage.nowPlayingArtist?.id !== triage.selectedId)
  return show ? <div className="ev-m-mini"><MiniPlayer docked /></div> : null
}
