"use client"

import { useMemo, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { createArtistSignals, type ArtistSignals, type ArtistSignalsDeps } from "@/lib/client/artist-signals"
import type { Signal } from "@/lib/signal"

export interface UseArtistSignalsOptions {
  /** Artist IDs to pre-populate the saved set (e.g. from a server query). Read once at mount. */
  initialSavedIds?: string[]
  /** Read once at mount. Defaults: DEFAULT_FEEDBACK_MESSAGES, DEFAULT_SAVES_MESSAGES. */
  errorMessages?: ArtistSignalsDeps["messages"]
}

export interface UseArtistSignalsResult {
  /** Visible verdict per artist (optimistic). */
  signals: ReadonlyMap<string, Signal>
  /** Visible saved set (optimistic). */
  savedIds: ReadonlySet<string>
  setSignal: ArtistSignals["setSignal"]
  /** Put an artist back to an earlier verdict (the feed's Undo). Optimistic. */
  restore: ArtistSignals["restore"]
  /** Optimistic; a save is ordered after the artist's verdict requests by the controller. */
  toggleSave: ArtistSignals["toggleSave"]
  /** History's Return to feed (not optimistic); "unrated" when only the verdict went. */
  returnToFeed: ArtistSignals["returnToFeed"]
}

/** React adapter for `createArtistSignals` (lib/client/artist-signals). Callbacks are stable. */
export function useArtistSignals(opts?: UseArtistSignalsOptions): UseArtistSignalsResult {
  const [api] = useState(() =>
    createArtistSignals({ toast, initialSavedIds: opts?.initialSavedIds, messages: opts?.errorMessages }),
  )
  const signals = useSyncExternalStore(api.verdicts.subscribe, api.verdicts.snapshot, api.verdicts.snapshot)
  const saved = useSyncExternalStore(api.saved.subscribe, api.saved.snapshot, api.saved.snapshot)
  const savedIds = useMemo(() => new Set(saved.keys()), [saved])
  return { signals, savedIds, setSignal: api.setSignal, restore: api.restore, toggleSave: api.toggleSave, returnToFeed: api.returnToFeed }
}
