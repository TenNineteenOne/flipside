"use client"

import "./feed.css"
import { useEffect, useRef, useState } from "react"
import { DAILY_UPDATES } from "@/lib/playlist/limit"

/**
 * localStorage key: the local date (YYYY-MM-DD) on which "Don't ask again today" was ticked, plus
 * ":both" or ":only" when the box also asked about the playlist.
 */
export const REGEN_SKIP_KEY = "flipside.regen-skip"

/** Today's date in the viewer's own timezone, so "today" ends at their midnight. */
export function localDay(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

/** Regenerate the Feed alone, or update the playlist from it too. */
export type RegenChoice = "only" | "both"
/** limit: there is a playlist, but today's updates are used up. */
export type PlaylistChoice = "none" | "ready" | "limit"

/**
 * What a press on Regenerate does. Without a playlist it asks only when unrated cards would be lost
 * and the viewer hasn't opted out today. With one it always asks, unless today's answer is remembered.
 */
export function regenPlan(remaining: number, stored: string | null, today: string, playlist: PlaylistChoice): "ask" | RegenChoice {
  const [day, choice] = (stored ?? "").split(":")
  if (playlist === "none") return remaining > 0 && day !== today ? "ask" : "only"
  if (day !== today) return "ask"
  if (choice === "only") return "only"
  return choice === "both" && playlist === "ready" ? "both" : "ask"
}

export function readRegenSkip(): string | null {
  try {
    return localStorage.getItem(REGEN_SKIP_KEY)
  } catch {
    return null
  }
}

export function writeRegenSkip(value: string): void {
  try {
    localStorage.setItem(REGEN_SKIP_KEY, value)
  } catch {
    // private mode: the dialog just asks again next time
  }
}

/**
 * "Regenerate your feed?" (native modal dialog, styled like the shortcut sheet). Esc, the backdrop
 * and Cancel close it without regenerating; the others report the choice and whether the box was ticked.
 */
export function RegenerateDialog({ open, remaining, playlist = "none", onCancel, onConfirm }: {
  open: boolean
  remaining: number
  playlist?: PlaylistChoice
  onCancel: () => void
  onConfirm: (choice: RegenChoice, skipToday: boolean) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const [skip, setSkip] = useState(false)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      setSkip(false) // reset per opening
      d.showModal()
      // Not autoFocus: React only writes that attribute on the server, and it can end up on another button.
      cancel.current?.focus()
    }
    if (!open && d.open) d.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className="ev-feed ev-sheet ev-regen-dialog"
      aria-labelledby="ev-regen-title"
      aria-describedby="ev-regen-body ev-regen-limit"
      onClose={onCancel}
      onClick={(e) => e.target === e.currentTarget && onCancel()}
    >
      <div className="ev-sheet-inner">
        <h2 id="ev-regen-title" className="ev-regen-title">Regenerate your feed?</h2>
        <p id="ev-regen-body" className="ev-regen-body">
          {remaining > 0 ? `Your ${remaining} unrated ${remaining === 1 ? "artist" : "artists"} will be replaced.` : "You’ll get a new set of artists."}
          {playlist === "ready" && " Update your Spotify playlist with the new ones too?"}
        </p>
        {playlist === "limit" && (
          <p id="ev-regen-limit" className="ev-regen-body">
            Your playlist has had its {DAILY_UPDATES} updates for today, so it will keep its current songs. You can update it tomorrow.
          </p>
        )}
        <label className="ev-regen-skip">
          <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} />
          {playlist === "ready" ? "Remember my choice for today" : "Don’t ask again today"}
        </label>
        {/* Cancel takes focus, so a stray Enter or Space never wipes the feed. */}
        {playlist === "none" ? (
          <div className="ev-regen-actions">
            <button type="button" className="ev-btn ev-btn-ghost" ref={cancel} onClick={onCancel}>Cancel</button>
            <button type="button" className="ev-btn ev-regen" onClick={() => onConfirm("only", skip)}>Yes, regenerate</button>
          </div>
        ) : (
          <div className="ev-regen-actions" data-stack>
            {playlist === "ready" && (
              <button type="button" className="ev-btn ev-regen" onClick={() => onConfirm("both", skip)}>Regenerate and update playlist</button>
            )}
            <button type="button" className={playlist === "ready" ? "ev-btn ev-btn-ghost" : "ev-btn ev-regen"} onClick={() => onConfirm("only", skip)}>Regenerate only</button>
            <button type="button" className="ev-btn ev-regen-cancel" ref={cancel} onClick={onCancel}>Cancel</button>
          </div>
        )}
      </div>
    </dialog>
  )
}
