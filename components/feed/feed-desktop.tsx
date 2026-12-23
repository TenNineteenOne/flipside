"use client"

import "./feed.css"
import { memo, useEffect, useRef } from "react"
import { Bookmark, Heart, Pause, Play } from "lucide-react"
import { MiniPlayer } from "@/components/player/mini-player"
import { Art, artistVar, CardActions, EndState, LoadMore, Segments, TrackList, WhyLine, type FeedLayoutProps } from "@/components/feed/feed-parts"
import { QueueColumns } from "@/components/feed/feed-skeleton"
import { ShellSlot } from "@/components/shell/shell-context"
import { artworkFor } from "@/lib/feed/artwork"
import { whyParts, whyText } from "@/lib/feed/card-copy"
import { useLeaving } from "@/lib/hooks/use-leaving"
import { useReducedMotion } from "@/lib/hooks/use-reduced-motion"
import type { FeedTriage } from "@/lib/hooks/use-feed-triage"
import type { CardArtist } from "@/lib/cards/card-artist"

const rowKey = (a: CardArtist) => a.id

/**
 * Desktop feed (≥900px wide and ≥540px tall): queue column + focus pane, filling the shell's main
 * area (the `shell-fill` class opts out of the 520px column; see shell.css).
 * Presentation only: every decision goes through the triage hook.
 */
export function FeedDesktop({ triage, onLoadMore, generating, playlist, playlistLink, challenge, onShown }: FeedLayoutProps) {
  useEffect(() => onShown?.("desktop"), [onShown])
  const { visible, selected, selectedId, signals, remaining, total, tuning } = triage
  // Less/dismissed rows fade and slide out (feed.css, .ev-row[data-leaving]); the list then closes up.
  const rows = useLeaving(visible, rowKey, !useReducedMotion())
  // The column labels stick just under the (sticky, variable-height) queue header: feed.css reads its height.
  const headRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const head = headRef.current
    if (!head?.parentElement) return
    const queue = head.parentElement
    const ro = new ResizeObserver(() => queue.style.setProperty("--ev-head-h", `${head.offsetHeight}px`))
    ro.observe(head)
    return () => ro.disconnect()
  }, [])
  return (
    <div className="ev-feed ev-app shell-fill">
      {tuning.more.length + tuning.less.length > 0 && (
        <ShellSlot name="rail">
          <section className="ev-feed ev-tuning" aria-label="What flipside has learned this session">
            <h2 className="ev-rail-heading">Tuning</h2>
            {tuning.more.length > 0 && (
              <div className="ev-tune-group">
                <span className="ev-tune-label">Leaning toward</span>
                <ul className="ev-chips">{tuning.more.map((g) => <li key={g} className="ev-chip ev-chip-more" title={g}>{g}</li>)}</ul>
              </div>
            )}
            {tuning.less.length > 0 && (
              <div className="ev-tune-group">
                <span className="ev-tune-label">Leaning away</span>
                <ul className="ev-chips">{tuning.less.map((g) => <li key={g} className="ev-chip" title={g}>{g}</li>)}</ul>
              </div>
            )}
          </section>
        </ShellSlot>
      )}
      <section className="ev-queue" aria-labelledby="ev-queue-title">
        <header ref={headRef} className="ev-queue-head">
          <div>
            <h1 id="ev-queue-title" className="ev-queue-title">Today&rsquo;s flipside</h1>
          </div>
          <div className="ev-progress" aria-label={`${remaining} of ${total} left`}>
            <ol className="ev-strip" aria-hidden style={{ "--n": triage.ids.length } as React.CSSProperties}>
              <Segments triage={triage} />
            </ol>
          </div>
          {playlist}
          <div className="ev-wander-bar">
            <div className="ev-wander-chal">{challenge}</div>
            <div className="ev-wander-ctl"><LoadMore onLoadMore={onLoadMore} generating={generating} /></div>
          </div>
        </header>

        {/* no labels floating above an emptied queue */}
        {rows.shown.length > 0 && <QueueColumns />}
        <ul className="ev-rows" aria-label="Artist queue">
          {rows.shown.map(({ item: a, leaving }, i) => (
            <QueueRow
              key={a.id}
              a={a}
              leaving={leaving}
              sel={a.id === selectedId}
              liked={signals.get(a.id) === "thumbs_up"}
              saved={triage.savedIds.has(a.id)}
              playing={triage.isPlaying(a)}
              eager={i === 0}
              select={triage.select}
              togglePlay={triage.togglePlay}
              done={rows.done}
            />
          ))}
        </ul>
        {visible.length > 0 && remaining === 0 && <p className="ev-queue-foot">Queue clear.</p>}
        <div className="ev-queue-more"><LoadMore onLoadMore={onLoadMore} generating={generating} /></div>
      </section>

      <section className="ev-focus" aria-label="Selected artist">
        {/* Announce only the newly selected artist, not the whole card and player. */}
        <p className="sr-only" aria-live="polite">{selected?.name ?? ""}</p>
        <div className="ev-focus-scroll">
          {selected ? (
            <FocusCard key={selected.id} a={selected} triage={triage} />
          ) : (
            <EndState triage={triage} onLoadMore={onLoadMore} generating={generating} playlistLink={playlistLink} />
          )}
        </div>
        <MiniPlayer docked />
      </section>
    </div>
  )
}

/**
 * One queue row. Memoized on plain values (the triage actions are stable), so a verdict re-renders the rows it
 * changed, not the whole queue.
 */
const QueueRow = memo(function QueueRow({ a, leaving, sel, liked, saved, playing, eager, select, togglePlay, done }: {
  a: CardArtist; leaving: boolean; sel: boolean; liked: boolean; saved: boolean; playing: boolean; eager: boolean
  select: (id: string) => void; togglePlay: (a: CardArtist) => void; done: (key: string) => void
}) {
  return (
    <li
      id={leaving ? undefined : `ev-row-${a.id}`}
      className="ev-row"
      data-sel={(sel && !leaving) || undefined}
      data-liked={liked || undefined}
      data-leaving={leaving || undefined}
      inert={leaving}
      style={artistVar(a)}
      onAnimationEnd={leaving ? (e) => { if (e.target === e.currentTarget) done(a.id) } : undefined}
    >
      <button type="button" className="ev-row-select" onClick={() => select(a.id)} aria-label={`Select ${a.name}`} aria-current={sel || undefined} />
      <button
        type="button"
        className="ev-row-art"
        onClick={() => { select(a.id); togglePlay(a) }}
        aria-label={playing ? `Pause ${a.name}` : `Play ${a.name}`}
        data-playing={playing || undefined}
      >
        <Art a={a} src={artworkFor(a)} size={48} className="ev-row-img" eager={eager} />
        <span className="ev-row-art-icon" aria-hidden>
          {playing ? <Pause size={16} fill="currentColor" strokeWidth={0} /> : <Play size={16} fill="currentColor" strokeWidth={0} />}
        </span>
      </button>
      <div className="ev-row-text">
        <span className="ev-row-name">
          <span className="ev-row-name-t">{a.name}</span>
          {playing && <span className="ev-eq" aria-label="Playing"><i /><i /><i /></span>}
        </span>
        <span className="ev-row-why" data-far={whyParts(a.why)?.far}>{whyText(a.why)}</span>
      </div>
      <span className="ev-row-genre" title={a.genres[0]}>{a.genres[0] && <><span className="sr-only">Genre: </span>{a.genres[0]}</>}</span>
      <span className="ev-row-pop">
        <span className="sr-only">Popularity: </span>
        <span className="ev-meter" aria-hidden><span style={{ width: `${a.popularity}%` }} /></span>
        <span className="ev-row-pop-n">{a.popularity}</span>
        <span className="sr-only"> out of 100</span>
      </span>
      <span className="ev-row-state">
        {liked ? (
          <span className="ev-liked-tag"><Heart size={13} fill="currentColor" strokeWidth={0} aria-hidden />Liked</span>
        ) : saved ? (
          <span className="ev-saved-tag"><Bookmark size={13} fill="currentColor" strokeWidth={0} aria-hidden />Saved</span>
        ) : null}
      </span>
    </li>
  )
})

function FocusCard({ a, triage }: { a: CardArtist; triage: FeedTriage }) {
  const tracks = a.topTracks
  const canPlay = tracks.some((t) => t.previewUrl)
  const art = artworkFor({ imageUrl: a.imageUrl, topTracks: tracks })

  return (
    <article className="ev-card" style={artistVar(a)}>
      <div className="ev-card-hero">
        <div className="ev-card-art-wrap">
          <Art a={a} src={art} size={600} className="ev-card-art" alt={`${tracks[0]?.albumName || a.name} cover art`} eager priority />
          <div className="ev-card-title">
            <h2 className="ev-card-name">{a.name}</h2>
            {a.genres.length > 0 && <p className="ev-card-genres">{a.genres.join(" · ")}</p>}
          </div>
        </div>
        <WhyLine why={a.why} className="ev-card-why" />
      </div>

      <CardActions a={a} triage={triage} />

      {canPlay ? (
        <TrackList a={a} triage={triage} tracks={tracks} />
      ) : (
        <p className="ev-tracks-empty">No preview available</p>
      )}
    </article>
  )
}
