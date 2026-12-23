"use client"

import "./feed.css"
import { memo, useRef } from "react"
import { Heart, Pause, Play, ThumbsDown, X } from "lucide-react"
import { Art, artistVar, CardActions, TrackList, verdictOf, WhyLine } from "@/components/feed/feed-parts"
import { artworkFor } from "@/lib/feed/artwork"
import { release } from "@/lib/feed/swipe"
import type { FeedTriage } from "@/lib/hooks/use-feed-triage"
import type { CardArtist } from "@/lib/cards/card-artist"


/** The snap-back: framer-motion's drag spring (stiffness 200, damping 40) as a CSS linear() curve in feed.css. */
const SNAP_MS = 900
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches

/**
 * Horizontal swipe on a card that stays where it is (the scroller moves on): the card follows the finger once
 * the gesture passes 10px sideways (10px down first: the gesture is the page's), and a release past the
 * threshold commits at once while the card springs back to rest; it ignores new drags until it is back.
 * A cancelled pointer (the browser took the gesture over, a call came in) never commits.
 * The offset lives in the card's --ev-x (feed.css draws the shift, tilt and verdict overlays from it), written
 * straight to the element so a drag never re-renders. Reduced motion: no tilt, no spring, the card jumps back.
 */
function useSwipe(ref: React.RefObject<HTMLElement | null>, onCommit: (dir: 1 | -1) => void) {
  const st = useRef({ busy: false, cancelled: false, moved: false, x: 0, timer: 0 })
  const set = (x: number) => { st.current.x = x; ref.current?.style.setProperty("--ev-x", String(x)) }
  const settle = () => { Object.assign(st.current, { busy: false, x: 0 }); delete ref.current?.dataset.drag; delete ref.current?.dataset.snap }

  const onPointerDown = (e: React.PointerEvent) => {
    const el = ref.current, s = st.current
    if (s.busy || !el || e.button !== 0 || !e.isPrimary) return
    // Caught mid snap-back: carry on from where the card is.
    clearTimeout(s.timer)
    const from = el.dataset.drag ? parseFloat(getComputedStyle(el).getPropertyValue("--ev-x")) || 0 : 0
    delete el.dataset.snap
    set(from)
    s.cancelled = false
    const id = e.pointerId, x0 = e.clientX, y0 = e.clientY
    let axis: "x" | "y" | null = null
    const trail: { x: number; t: number }[] = [{ x: x0, t: e.timeStamp }]
    const move = (m: PointerEvent) => {
      if (m.pointerId !== id) return
      const dx = m.clientX - x0, dy = m.clientY - y0
      trail.push({ x: m.clientX, t: m.timeStamp })
      if (!axis) axis = Math.abs(dy) > 10 ? "y" : Math.abs(dx) > 10 ? "x" : null
      if (axis === "x") { el.dataset.drag = ""; set(from + dx) }
    }
    const end = (u: PointerEvent) => {
      if (u.pointerId !== id) return
      removeEventListener("pointermove", move)
      removeEventListener("pointerup", end)
      removeEventListener("pointercancel", end)
      s.moved = Math.abs(s.x - from) >= 4
      const dir = s.cancelled || u.type === "pointercancel" || axis !== "x" ? 0 : release(trail, { x: u.clientX, t: u.timeStamp })
      s.cancelled = false
      if (reduced()) { set(0); settle() }
      else if (el.dataset.drag !== undefined) {
        s.busy = !!dir
        el.dataset.snap = ""
        set(0)
        s.timer = window.setTimeout(settle, SNAP_MS)
      }
      // The card can be gone by now (a Regenerate, the tablet's next artist): never judge what is not shown.
      if (dir && el.isConnected) onCommit(dir)
    }
    addEventListener("pointermove", move)
    addEventListener("pointerup", end)
    addEventListener("pointercancel", end)
  }
  return {
    onPointerDown,
    onCancel: () => { st.current.cancelled = true },
    /** A click that ends a drag is not a tap (a keyboard click, detail 0, always is). */
    tap: (e: React.MouseEvent) => e.detail === 0 || !st.current.moved,
  }
}

/**
 * One artist as a phone / tablet card, in the desktop focus card's order: artwork filling the height
 * that is left, with the name and genres over its lower edge; the why sentence; the six-action icon
 * row (CardActions); up to three previews as rows (TrackList). Sized against the nearest size
 * container (a Snap page; the tablet stage). Presentation only.
 */
interface SnapCardProps {
  a: CardArtist; triage: FeedTriage; eager?: boolean
  /** Tablet stage: the card arrives with a small scale-up (never from transparent). */
  enter?: boolean
}

/**
 * Whether a card would draw and act the same: one artist's verdict re-renders that card, not every card on the
 * page. Lists every `triage` read of SnapCard, CardActions and TrackList: a new read there goes here too.
 * Exported for its test.
 */
export function sameCard(p: SnapCardProps, n: SnapCardProps) {
  const { a } = n
  const [t, u] = [p.triage, n.triage]
  return p.a === a && p.eager === n.eager && p.enter === n.enter &&
    t.signals.get(a.id) === u.signals.get(a.id) && t.savedIds.has(a.id) === u.savedIds.has(a.id) &&
    t.isPlaying(a) === u.isPlaying(a) && a.topTracks.every((x) => t.isCurrentTrack(a, x) === u.isCurrentTrack(a, x)) &&
    t.musicPlatform === u.musicPlatform && t.artistLink === u.artistLink && t.share === u.share &&
    t.judge === u.judge && t.togglePlay === u.togglePlay && t.playTrack === u.playTrack && t.save === u.save
}

export const SnapCard = memo(function SnapCard({ a, triage, eager = false, enter = false }: SnapCardProps) {
  const tracks = a.topTracks
  const art = artworkFor({ imageUrl: a.imageUrl, topTracks: tracks })

  const playable = tracks.some((t) => t.previewUrl)
  const playing = triage.isPlaying(a)

  const v = verdictOf(triage.signals.get(a.id))
  const ref = useRef<HTMLElement>(null)
  const sw = useSwipe(ref, (dir) => triage.judge(a.id, dir > 0 ? "thumbs_up" : "thumbs_down", { toggle: false, advance: true }))

  return (
    <article
      ref={ref}
      className="ev-m-card"
      data-v={v}
      data-enter={enter || undefined}
      style={artistVar(a)}
      onPointerDown={sw.onPointerDown}
      onDragStart={(e) => e.preventDefault()}
      onPointerCancel={sw.onCancel}
      onTouchCancel={sw.onCancel}
      aria-label={`${a.name}. Swipe right for more like this, left for less.`}
    >
      <div className="ev-m-art">
        <Art a={a} src={art} size={600} className="ev-m-img" alt={`${tracks[0]?.albumName || a.name} cover art`} eager={eager} priority={eager} />
        {/* Shown by feed.css only where the preview rows are hidden (short pages, #214). A click that ends a drag is not a tap. */}
        {playable && (
          <button type="button" className="ev-m-play" onClick={(e) => { if (sw.tap(e)) triage.togglePlay(a) }} aria-label={`${playing ? "Pause" : "Play"} ${a.name} preview`}>
            <span aria-hidden>{playing ? <Pause size={18} fill="currentColor" strokeWidth={0} /> : <Play size={18} fill="currentColor" strokeWidth={0} />}</span>
          </button>
        )}
        <div className="ev-m-title">
          <h2 className="ev-m-name">{a.name}</h2>
          {a.genres.length > 0 && <p className="ev-m-genres">{a.genres.join(" · ")}</p>}
        </div>
        <div className="ev-m-verdict ev-m-verdict-more" aria-hidden>
          <span><Heart size={18} fill="currentColor" strokeWidth={0} />More like this</span>
        </div>
        <div className="ev-m-verdict ev-m-verdict-less" aria-hidden>
          <span><ThumbsDown size={18} strokeWidth={2} />Less like this</span>
        </div>
        {v && <Badge v={v} />}
      </div>

      <div className="ev-m-info">
        <WhyLine why={a.why} className="ev-m-why" />
        <CardActions a={a} triage={triage} />
        {playable ? (
          <TrackList a={a} triage={triage} tracks={tracks} />
        ) : (
          <p className="ev-tracks-empty">No preview available</p>
        )}
      </div>
    </article>
  )
}, sameCard)

/** "Liked" / "Less like this" / "Dismissed" on a decided card. */
function Badge({ v }: { v: "liked" | "passed" | "dismissed" }) {
  if (v === "liked") return <span className="ev-m-liked"><Heart size={13} fill="currentColor" strokeWidth={0} aria-hidden />Liked</span>
  return (
    <span className="ev-m-judged">
      {v === "passed" ? <ThumbsDown size={13} aria-hidden /> : <X size={13} aria-hidden />}
      {v === "passed" ? "Less like this" : "Dismissed"}
    </span>
  )
}
