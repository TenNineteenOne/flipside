"use client"

import { useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { createArtistFeedback, type ArtistFeedback } from "@/lib/client/artist-signals"
import type { Signal } from "@/lib/signal"

export interface UseArtistFeedbackOptions {
  /** Read once at mount. */
  errorMessages?: {
    /** Default: "Couldn't undo — try again" */
    undoFailed?: string
    /** Default: "Couldn't save feedback — try again" */
    saveFailed?: string
    /** A 409 (another device changed the verdict). Default: "Changed on another device. Showing the latest." */
    changedElsewhere?: string
  }
}

export interface UseArtistFeedbackResult {
  /** Visible signal per artist (optimistic). */
  signals: ReadonlyMap<string, Signal>
  setSignal: ArtistFeedback["setSignal"]
  removeSignal: ArtistFeedback["removeSignal"]
  dismiss: ArtistFeedback["dismiss"]
  /** History's Return to feed (not optimistic); "unrated" when only the verdict went. */
  returnToFeed: ArtistFeedback["returnToFeed"]
  /** Put an artist back to an earlier verdict (the feed's Undo). Optimistic. */
  restore: ArtistFeedback["restore"]
  /** A save of this artist (its outcome): seen_at it stamped stays through `restore`. */
  markSeen: ArtistFeedback["markSeen"]
}

/** React adapter for `createArtistFeedback` (lib/client/artist-signals). Callbacks are stable. */
export function useArtistFeedback(opts?: UseArtistFeedbackOptions): UseArtistFeedbackResult {
  const [api] = useState(() => createArtistFeedback({ toast, messages: opts?.errorMessages }))

  const signals = useSyncExternalStore(api.store.subscribe, api.store.snapshot, api.store.snapshot)
  return { signals, setSignal: api.setSignal, removeSignal: api.removeSignal, dismiss: api.dismiss, returnToFeed: api.returnToFeed, restore: api.restore, markSeen: api.markSeen }
}
