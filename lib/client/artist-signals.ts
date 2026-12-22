import { createKeyedSerializer } from "@/lib/keyed-serializer"
import type { Signal } from "@/lib/signal"

/**
 * Framework-free artist-signal controllers (feedback thumbs/skip, saves) under
 * `useArtistFeedback` / `useArtistSaves`. Both share one optimistic keyed
 * store:
 *
 *  - Optimistic: a tap updates the visible state immediately — even while an
 *    earlier request for the same artist is still in flight — and is
 *    classified against what the user saw when they tapped.
 *  - Serialized: network calls for one artist run strictly in tap order.
 *  - Rollback: the store tracks each artist's last *confirmed* value. When a
 *    call fails and no later call for that artist is still queued, the visible
 *    value falls back to the confirmed one. While later calls are queued the
 *    visible value is left alone — it already shows the user's latest intent,
 *    and the last call to settle decides.
 */

// ─── Generic optimistic keyed store ──────────────────────────────────────────

export interface OptimisticStore<V> {
  get(key: string): V | undefined
  /** The last value the server confirmed for `key` (what it holds once every earlier request has settled). */
  confirmed(key: string): V | undefined
  snapshot(): ReadonlyMap<string, V>
  subscribe(listener: () => void): () => void
  /** Show `target` now; run `send` in per-key order; resolve to its success. */
  optimistic(key: string, target: V | undefined, send: () => Promise<void>): Promise<boolean>
  /** Run `send` in per-key order; only on success show + confirm `target`. */
  confirmedOp(key: string, target: V | undefined, send: () => Promise<void>): Promise<boolean>
}

export function createOptimisticStore<V>(initial: Iterable<[string, V]> = []): OptimisticStore<V> {
  let visible: ReadonlyMap<string, V> = new Map(initial)
  let confirmed: ReadonlyMap<string, V> = visible
  const pending = new Map<string, number>()
  const queue = createKeyedSerializer()
  const listeners = new Set<() => void>()

  // Where each key first appeared: a key put back after a rollback returns to its place, not the end of the map.
  // Forgotten once the server confirms a removal: a re-add then goes to the end, as on the server.
  const rank = new Map<string, number>()
  let nextRank = 0
  const rankOf = (k: string) => rank.get(k) ?? (rank.set(k, nextRank), nextRank++)
  const confirm = (key: string, v: V | undefined) => {
    confirmed = withKey(confirmed, key, v)
    if (v === undefined) rank.delete(key)
  }
  for (const k of visible.keys()) rankOf(k)
  function withKey(m: ReadonlyMap<string, V>, key: string, v: V | undefined): ReadonlyMap<string, V> {
    if (m.get(key) === v && (v !== undefined || !m.has(key))) return m
    const n = new Map(m)
    if (v === undefined) {
      n.delete(key)
      return n
    }
    n.set(key, v)
    const r = rankOf(key)
    return m.has(key) || ![...m.keys()].some((k) => rankOf(k) > r) ? n : new Map([...n].sort((x, y) => rankOf(x[0]) - rankOf(y[0])))
  }
  function show(key: string, v: V | undefined) {
    const next = withKey(visible, key, v)
    if (next === visible) return
    visible = next
    for (const l of listeners) l()
  }

  return {
    get: (key) => visible.get(key),
    confirmed: (key) => confirmed.get(key),
    snapshot: () => visible,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    optimistic(key, target, send) {
      show(key, target)
      pending.set(key, (pending.get(key) ?? 0) + 1)
      return queue(key, async () => {
        let ok = true
        try {
          await send()
          confirm(key, target)
        } catch {
          ok = false
        }
        const left = (pending.get(key) ?? 1) - 1
        if (left === 0) pending.delete(key)
        else pending.set(key, left)
        if (!ok && left === 0) show(key, confirmed.get(key))
        return ok
      })
    },

    confirmedOp(key, target, send) {
      return queue(key, async () => {
        try {
          await send()
        } catch {
          return false
        }
        confirm(key, target)
        show(key, target)
        return true
      })
    },
  }
}

export interface ToastErrorLike {
  error: (message: string) => void
}

// ─── Feedback ────────────────────────────────────────────────────────────────

export const DEFAULT_FEEDBACK_MESSAGES = {
  undoFailed: "Couldn't undo. Try again.",
  saveFailed: "Couldn't save feedback. Try again.",
} as const

/**
 * Build the DELETE URL for an undo operation. `shown` is the verdict the device was showing: the
 * server deletes only while it still holds that one, so a device with an out-of-date screen can't
 * delete a newer verdict from another device. Without it (History) the verdict goes whatever it is.
 */
export function buildFeedbackDeleteUrl(artistId: string, shown?: Signal): string {
  return `/api/feedback/${encodeURIComponent(artistId)}${shown ? `?signal=${shown}` : ""}`
}

/**
 * "delete" — undo (thumbs_up toggled off)
 * "post"   — normal signal (thumbs_up first time, thumbs_down, etc.)
 */
export function classifyFeedbackOp(
  signal: Signal,
  currentSignal: Signal | undefined,
): "delete" | "post" {
  if (signal === "thumbs_up" && currentSignal === "thumbs_up") return "delete"
  return "post"
}

export interface ArtistFeedbackDeps {
  fetchImpl?: typeof fetch
  toast: ToastErrorLike
  messages?: { undoFailed?: string; saveFailed?: string }
}

export interface ArtistFeedback {
  store: OptimisticStore<Signal>
  /**
   * Set a signal (optimistic, serialized per artist). thumbs_up on an already
   * thumbs_up artist → DELETE /api/feedback/{id} (undo; seen_at stays set, so
   * session-only); else POST. Resolves to
   * success; failures toast.
   */
  setSignal(artistId: string, signal: Signal): Promise<boolean>
  /**
   * Tell the controller that seen_at is (about to be) stamped outside it while the artist
   * shows as undecided (a save: POST /api/saves), so `restore` leaves it stamped. Called at the
   * tap, not when the save answers, so an Undo before then still reads it; `seen` false takes it
   * back when the save failed. Returns whether it was marked before the call, so a caller can take
   * back only a mark it added.
   */
  markSeen(artistId: string, seen?: boolean): boolean
  /**
   * Unconditionally DELETE the artist's feedback. Not optimistic: the signal
   * clears only once the server confirms (History keeps the row until then).
   */
  removeSignal(artistId: string): Promise<boolean>
  /**
   * DELETE /api/dismiss/{id} — clears skip_at + seen_at for a dismissed
   * artist (no feedback row exists). Not optimistic. Failures toast undoFailed.
   */
  dismiss(artistId: string): Promise<boolean>
  /**
   * The feed's Undo: put the artist back to `previous` (a signal, or undefined
   * = undecided). Optimistic and serialized like `setSignal`, so a later tap
   * wins over an in-flight undo; a failure with nothing queued after it falls
   * back to the last confirmed value and toasts undoFailed.
   *
   * What each endpoint changes (migration 0036 rpc_*_v2):
   *   POST thumbs_up/down — upserts the feedback row, sets seen_at
   *   POST skip           — sets skip_at + seen_at; leaves any feedback row alone
   *   DELETE feedback     — soft-deletes the feedback row; seen_at stays
   *   DELETE dismiss      — clears skip_at + seen_at
   * So, from the visible value to `previous`:
   *   thumbs → undecided        DELETE feedback, then DELETE dismiss to clear the
   *                             seen_at the thumbs stamped, so the card is back
   *                             in the feed queue. Only the DELETE feedback when
   *                             seen_at was stamped before the thumbs (the artist
   *                             was saved or un-liked here): the rows end as they
   *                             were before the undone tap either way. The DELETE
   *                             dismiss is best-effort like the POST below: the
   *                             verdict is already gone, so client and server
   *                             agree on it; a failure leaves the card out of
   *                             the queue (History "Unrated")
   *   skip   → undecided        DELETE dismiss
   *   skip   → thumbs           DELETE dismiss, then POST thumbs (the row was
   *                             never removed; the POST only restores seen_at,
   *                             so it is best-effort: once the DELETE succeeded
   *                             the undo has succeeded, and a failed POST is
   *                             swallowed, so client and server agree on the
   *                             verdict)
   *   thumbs → skip             DELETE feedback (skip_at is still set); but a feedback row
   *                             that was already there under the Dismiss (Like, Dismiss, Like,
   *                             Undo) is put back as it was: same verdict, no request; else POST it
   *   anything else             POST previous; same value: no request
   */
  restore(artistId: string, previous: Signal | undefined): Promise<boolean>
}

export function createArtistFeedback({
  fetchImpl = fetch,
  toast,
  messages,
}: ArtistFeedbackDeps): ArtistFeedback {
  const store = createOptimisticStore<Signal>()
  // Artists shown as undecided here whose seen_at is stamped anyway: saved
  // (markSeen) or un-liked (DELETE feedback leaves seen_at). Kept per request
  // answer, read when Undo is tapped.
  const seenBefore = new Set<string>()
  // The feedback row a Dismiss left under it: a skip tapped while a thumbs showed (POST skip leaves the row).
  const underSkip = new Map<string, Signal>()
  const undoFailed = messages?.undoFailed ?? DEFAULT_FEEDBACK_MESSAGES.undoFailed
  const saveFailed = messages?.saveFailed ?? DEFAULT_FEEDBACK_MESSAGES.saveFailed

  async function del(url: string) {
    const res = await fetchImpl(url, { method: "DELETE" })
    if (!res.ok && res.status !== 204) throw new Error("Server error")
  }
  async function post(artistId: string, signal: Signal) {
    const res = await fetchImpl("/api/feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ artistId, signal }),
    })
    if (!res.ok) throw new Error("Server error")
  }
  async function undismiss(artistId: string) {
    const res = await fetchImpl(`/api/dismiss/${artistId}`, { method: "DELETE" })
    if (!res.ok) throw new Error("Server error")
    seenBefore.delete(artistId)
  }

  return {
    store,
    markSeen(artistId, seen = true) {
      const was = seenBefore.has(artistId)
      if (seen) seenBefore.add(artistId)
      else seenBefore.delete(artistId)
      return was
    },

    async setSignal(artistId, signal) {
      if (classifyFeedbackOp(signal, store.get(artistId)) === "delete") {
        const ok = await store.optimistic(artistId, undefined, async () => {
          await del(buildFeedbackDeleteUrl(artistId, "thumbs_up"))
          seenBefore.add(artistId)
        })
        if (!ok) toast.error(undoFailed)
        return ok
      }
      const ok = await store.optimistic(artistId, signal, async () => {
        // POST skip leaves a feedback row alone: note which one, from what the server confirmed (not
        // from the screen, where an earlier request that later fails would still show).
        if (signal === "skip") {
          const held = store.confirmed(artistId)
          if (held && held !== "skip") underSkip.set(artistId, held)
          else if (!held) underSkip.delete(artistId)
        }
        await post(artistId, signal)
      })
      if (!ok) toast.error(saveFailed)
      return ok
    },

    async restore(artistId, previous) {
      const current = store.get(artistId)
      if (current === previous) return true
      // Chosen when the job runs, not at the tap: what the earlier queued requests (an un-like) leave
      // stamped is only known once they have answered.
      const steps = (): Array<() => Promise<void>> => {
        const delFeedback = () => del(buildFeedbackDeleteUrl(artistId, current))
        return previous === undefined
          ? current === "skip"
            ? [() => undismiss(artistId)]
            : seenBefore.has(artistId)
              ? [delFeedback]
              : [delFeedback, () => undismiss(artistId).catch(() => {})]
          : current === "skip"
            ? [() => undismiss(artistId), () => post(artistId, previous).catch(() => {})]
            : previous === "skip" && current !== undefined
              ? underSkip.has(artistId)
                ? underSkip.get(artistId) === current ? [] : [() => post(artistId, underSkip.get(artistId)!)]
                : [delFeedback]
              : [() => post(artistId, previous)]
      }
      const ok = await store.optimistic(artistId, previous, async () => {
        for (const s of steps()) await s()
      })
      if (!ok) toast.error(undoFailed)
      return ok
    },

    async removeSignal(artistId) {
      const ok = await store.confirmedOp(artistId, undefined, () => del(buildFeedbackDeleteUrl(artistId)))
      if (!ok) toast.error(undoFailed)
      return ok
    },

    async dismiss(artistId) {
      const ok = await store.confirmedOp(artistId, undefined, () => undismiss(artistId))
      if (!ok) toast.error(undoFailed)
      return ok
    },
  }
}

// ─── Saves ───────────────────────────────────────────────────────────────────

export const DEFAULT_SAVES_MESSAGES = {
  saveFailed: "Couldn't save. Try again.",
  unsaveFailed: "Couldn't unsave. Try again.",
} as const

/** Fetch options for a save (POST) or unsave (DELETE) of /api/saves. */
export function buildSaveFetchInit(artistId: string, willUnsave: boolean): RequestInit {
  return {
    method: willUnsave ? "DELETE" : "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ artistId }),
  }
}

export interface ArtistSavesDeps {
  fetchImpl?: typeof fetch
  toast: ToastErrorLike
  initialSavedIds?: Iterable<string>
  messages?: { saveFailed?: string; unsaveFailed?: string }
}

export interface ArtistSaves {
  store: OptimisticStore<true>
  /** Optimistically flip saved state, then POST/DELETE /api/saves (serialized per artist). */
  toggleSave(artistId: string): Promise<boolean>
}

export function createArtistSaves({ fetchImpl = fetch, toast, initialSavedIds = [], messages }: ArtistSavesDeps): ArtistSaves {
  const store = createOptimisticStore<true>(Array.from(initialSavedIds, (id) => [id, true] as [string, true]))
  const saveFailed = messages?.saveFailed ?? DEFAULT_SAVES_MESSAGES.saveFailed
  const unsaveFailed = messages?.unsaveFailed ?? DEFAULT_SAVES_MESSAGES.unsaveFailed

  return {
    store,
    async toggleSave(artistId) {
      const willUnsave = store.get(artistId) === true
      const ok = await store.optimistic(artistId, willUnsave ? undefined : true, async () => {
        const res = await fetchImpl("/api/saves", buildSaveFetchInit(artistId, willUnsave))
        if (!res.ok) throw new Error("Server error")
      })
      if (!ok) toast.error(willUnsave ? unsaveFailed : saveFailed)
      return ok
    },
  }
}
