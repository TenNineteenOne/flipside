import { createKeyedSerializer } from "@/lib/keyed-serializer"
import type { HistorySignal, Signal } from "@/lib/signal"

/**
 * Framework-free artist-signal controllers (feedback thumbs/skip, saves) under
 * `useArtistFeedback` / `useArtistSaves`. Both share one optimistic keyed
 * store:
 *
 *  - Optimistic: a tap updates the visible state immediately — even while an
 *    earlier request for the same artist is still in flight — and is
 *    classified against what the user saw when they tapped (the intent).
 *  - Serialized: network calls for one artist run strictly in tap order. The
 *    feedback controller picks each job's requests when it runs, from what the
 *    server confirmed (see `restore`), so an earlier failure never leaves a
 *    later job acting on something that did not happen.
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
  /** From inside a running `send`: the server is known to hold `v` now (a step answered, or a refusal said so). */
  settle(key: string, v: V | undefined): void
  /** Resolves once every job queued for `key` so far has run. */
  after(key: string): Promise<void>
}

export function createOptimisticStore<V>(initial: Iterable<[string, V]> = []): OptimisticStore<V> {
  let visible: ReadonlyMap<string, V> = new Map(initial)
  let confirmed: ReadonlyMap<string, V> = visible
  const pending = new Map<string, number>()
  const queue = createKeyedSerializer()
  const listeners = new Set<() => void>()

  // Where each key first appeared: a key put back after a rollback returns to its place, not the end of the map.
  // Forgotten once it is gone both from the server and from the screen: a re-add then goes to the end, as on the
  // server. Not while it is still shown (put back before the removal answered): it would jump to the end.
  const rank = new Map<string, number>()
  let nextRank = 0
  const rankOf = (k: string) => rank.get(k) ?? (rank.set(k, nextRank), nextRank++)
  const forget = (key: string) => {
    if (!visible.has(key) && !confirmed.has(key)) rank.delete(key)
  }
  const confirm = (key: string, v: V | undefined) => {
    confirmed = withKey(confirmed, key, v)
    forget(key)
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
    forget(key)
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

    settle: confirm,

    after: (key) => queue(key, async () => {}),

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
  /** A 409: another device changed the verdict, and the screen now shows the one the server holds. */
  changedElsewhere: "Changed on another device. Showing the latest.",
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
  messages?: { undoFailed?: string; saveFailed?: string; changedElsewhere?: string }
}

export interface ArtistFeedback {
  store: OptimisticStore<Signal>
  /**
   * Set a signal (optimistic, serialized per artist). thumbs_up on an already
   * thumbs_up artist → un-like: DELETE /api/feedback/{id} (seen_at stays set, so
   * session-only); else POST. Resolves to success; failures toast.
   */
  setSignal(artistId: string, signal: Signal): Promise<boolean>
  /**
   * A save of the artist (POST /api/saves) stamps seen_at outside this controller. `save` sends it once `after`
   * resolves (every feedback job queued so far has run: an Undo's DELETE dismiss can't clear the save's seen_at), and
   * resolves to its outcome. An Undo then leaves seen_at stamped; it waits for the save's answer before it decides,
   * so a failed save marks nothing. Resolves to the save's outcome.
   */
  markSeen(artistId: string, save: (after: Promise<void>) => Promise<boolean>): Promise<boolean>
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
   * History's "Return to feed" for a row showing `row`: DELETE the feedback when the row has one (`removeSignal`),
   * then DELETE dismiss (`dismiss`). Not optimistic. "returned": the artist is a Feed card again. "unrated": the
   * verdict went but the dismiss failed, so the server holds an Unrated row (seen, no verdict); a retry as "skip"
   * sends only the dismiss. "failed": nothing changed. Failures toast undoFailed.
   */
  returnToFeed(artistId: string, row: HistorySignal): Promise<"returned" | "unrated" | "failed">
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
   * The requests are chosen when the job runs, from what the server is known to hold once every earlier request
   * for the artist has answered (`Held`), never from the screen at the tap. Already there: no request. Else:
   *   → undecided   DELETE feedback (the row), and DELETE dismiss when skip_at is set; with neither a save nor an
   *                 un-like having stamped seen_at, also DELETE dismiss to clear the seen_at the verdict stamped, so
   *                 the card is back in the queue. That one is best-effort: the verdict is already gone (History
   *                 "Unrated" on a failure)
   *   → skip        from a Like/Pass tapped over the Dismiss: the feedback row goes back to what it was before that
   *                 tap (DELETE it, or POST the earlier one; none when it is the same); POST skip if skip_at is unset
   *   → thumbs      POST thumbs, also over a Dismiss: skip_at stays under the row, which wins (DELETE dismiss would
   *                 clear seen_at too, and a rated card whose POST then failed would be back in the Feed)
   * A conditional DELETE refused with 409 (another device changed the verdict) shows the verdict the server holds:
   * if it is `previous`, the Undo has succeeded; else it fails once, with no retry.
   */
  restore(artistId: string, previous: Signal | undefined): Promise<boolean>
}

type Thumb = "thumbs_up" | "thumbs_down"
const isThumb = (s: Signal | undefined | null): s is Thumb => s === "thumbs_up" || s === "thumbs_down"

/** What the server holds for one artist, as far as the requests that answered tell. Read when a job runs. */
interface Held {
  /** The live feedback row. */
  row?: Thumb
  /** skip_at is set. */
  skip: boolean
  /** seen_at was stamped by a save or an un-like, not only by the verdict: an Undo leaves it. */
  kept: boolean
  /** The row before the last thumbs POST: an Undo of a Like/Pass tapped over a Dismiss puts it back. */
  rowBefore?: Thumb
}

/** One request of a job; `then` and `verdict`: what the server holds once it succeeded. Best-effort: a failure is swallowed. */
interface Step {
  send: () => Promise<void>
  then: (h: Held) => void
  verdict: Signal | undefined
  bestEffort?: boolean
}

/** A conditional DELETE the server refused (409): the verdict changed elsewhere. `row`: what it holds. */
class Refused extends Error {
  constructor(readonly row: Thumb | undefined) {
    super("Refused")
  }
}

export function createArtistFeedback({
  fetchImpl = fetch,
  toast,
  messages,
}: ArtistFeedbackDeps): ArtistFeedback {
  const store = createOptimisticStore<Signal>()
  const held = new Map<string, Held>()
  // Saves not answered yet, per artist: an Undo waits for them (their outcome decides `kept`).
  const saving = new Map<string, Promise<void>>()
  const undoFailed = messages?.undoFailed ?? DEFAULT_FEEDBACK_MESSAGES.undoFailed
  const saveFailed = messages?.saveFailed ?? DEFAULT_FEEDBACK_MESSAGES.saveFailed
  const changedElsewhere = messages?.changedElsewhere ?? DEFAULT_FEEDBACK_MESSAGES.changedElsewhere

  /** `job` through `store.optimistic`; a failure toasts `failed`, or `changedElsewhere` when a 409 ended it. */
  async function optimistic(artistId: string, v: Signal | undefined, failed: string, job: () => Promise<void>) {
    let refused = false
    const ok = await store.optimistic(artistId, v, () => job().catch((err) => {
      refused = err instanceof Refused
      throw err
    }))
    if (!ok) toast.error(refused ? changedElsewhere : failed)
    return ok
  }

  /** The artist's Held, squared with the confirmed verdict (a confirmed thumbs is the row; a confirmed skip is skip_at). */
  function heldFor(artistId: string): Held {
    let h = held.get(artistId)
    if (!h) held.set(artistId, (h = { skip: false, kept: false }))
    const v = store.confirmed(artistId)
    if (isThumb(v)) h.row = v
    if (v === "skip") h.skip = true
    return h
  }

  async function del(url: string) {
    const res = await fetchImpl(url, { method: "DELETE" })
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { signal?: unknown }
      if (body.signal === null || isThumb(body.signal as Signal)) throw new Refused((body.signal as Thumb | null) ?? undefined)
    }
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
  }

  const steps = {
    post: (artistId: string, signal: Signal, verdict: Signal | undefined = signal): Step => ({
      send: () => post(artistId, signal),
      then: (h) => {
        if (signal === "skip") h.skip = true
        else [h.rowBefore, h.row] = [h.row, signal]
      },
      verdict,
    }),
    del: (artistId: string, row: Thumb, verdict: Signal | undefined, unlike: boolean): Step => ({
      send: () => del(buildFeedbackDeleteUrl(artistId, row)),
      then: (h) => {
        h.row = undefined
        if (unlike) h.kept = true // seen_at stays
      },
      verdict,
    }),
    undismiss: (artistId: string, verdict: Signal | undefined, bestEffort = false): Step => ({
      send: () => undismiss(artistId),
      then: (h) => {
        h.skip = false
        h.kept = false
      },
      verdict,
      bestEffort,
    }),
  }

  /** The requests that take the server from what it holds now to `target` (see `restore`). `unlike`: seen_at stays. */
  function plan(artistId: string, target: Signal | undefined, unlike: boolean): Step[] {
    const h = heldFor(artistId)
    const current = store.confirmed(artistId)
    if (current === target) return []
    if (target === undefined) {
      const out: Step[] = []
      if (h.row) out.push(steps.del(artistId, h.row, h.skip ? "skip" : undefined, unlike))
      if (h.skip) out.push(steps.undismiss(artistId, undefined))
      else if (!unlike && !h.kept) out.push(steps.undismiss(artistId, undefined, true))
      return out
    }
    if (target === "skip") {
      const out: Step[] = []
      if (isThumb(current) && h.row !== h.rowBefore) {
        const after = h.skip ? "skip" : h.rowBefore
        out.push(h.rowBefore ? steps.post(artistId, h.rowBefore, after) : steps.del(artistId, h.row!, after, false))
      }
      if (!h.skip) out.push(steps.post(artistId, "skip"))
      return out
    }
    // Over a Dismiss too: DELETE dismiss would clear seen_at with skip_at, and a failed POST after it would put a
    // rated card back in the Feed. skip_at stays under the row, which wins (History; `plan` for undecided clears both).
    return [steps.post(artistId, target)]
  }

  /** Send `planned` in order; each success updates Held and the confirmed verdict. Throws on the first failure. */
  async function run(artistId: string, target: Signal | undefined, planned: Step[]) {
    for (const s of planned) {
      try {
        await s.send()
      } catch (err) {
        if (err instanceof Refused) {
          const h = heldFor(artistId)
          h.row = err.row
          const now = h.row ?? (h.skip ? "skip" : undefined)
          store.settle(artistId, now)
          if (now === target) return // another device already put it where this one wanted
        }
        if (s.bestEffort) continue
        throw err
      }
      s.then(heldFor(artistId))
      store.settle(artistId, s.verdict)
    }
  }

  async function removeSignal(artistId: string) {
    const ok = await store.confirmedOp(artistId, undefined, async () => {
      await del(buildFeedbackDeleteUrl(artistId))
      heldFor(artistId).row = undefined
    })
    if (!ok) toast.error(undoFailed)
    return ok
  }

  async function dismiss(artistId: string) {
    const ok = await store.confirmedOp(artistId, undefined, async () => {
      await undismiss(artistId)
      steps.undismiss(artistId, undefined).then(heldFor(artistId))
    })
    if (!ok) toast.error(undoFailed)
    return ok
  }

  return {
    store,
    markSeen(artistId, save) {
      const saved = save(store.after(artistId))
      const answered = saved.then((ok) => { if (ok) heldFor(artistId).kept = true }, () => {})
      saving.set(artistId, Promise.all([saving.get(artistId), answered]).then(() => {}))
      return saved
    },

    async setSignal(artistId, signal) {
      if (classifyFeedbackOp(signal, store.get(artistId)) === "delete") {
        return optimistic(artistId, undefined, undoFailed, () => run(artistId, undefined, plan(artistId, undefined, true)))
      }
      return optimistic(artistId, signal, saveFailed, () => run(artistId, signal, [steps.post(artistId, signal)]))
    },

    async restore(artistId, previous) {
      // Only saves tapped before: a later one waits for this job (`markSeen`).
      const saved = saving.get(artistId)
      return optimistic(artistId, previous, undoFailed, async () => {
        await saved
        await run(artistId, previous, plan(artistId, previous, false))
      })
    },

    removeSignal,
    dismiss,

    async returnToFeed(artistId, row) {
      const rated = hasFeedbackRow(row)
      if (rated && !(await removeSignal(artistId))) return "failed"
      if (await dismiss(artistId)) return "returned"
      return rated ? "unrated" : "failed"
    },
  }
}

/** Liked/Less rows have a feedback row to remove; Unrated/Dismissed only have cache stamps. */
export function hasFeedbackRow(signal: HistorySignal): boolean {
  return signal === "thumbs_up" || signal === "thumbs_down"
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
  /** Optimistically flip saved state, then POST/DELETE /api/saves (serialized per artist), once `after` resolves. */
  toggleSave(artistId: string, after?: Promise<unknown>): Promise<boolean>
}

export function createArtistSaves({ fetchImpl = fetch, toast, initialSavedIds = [], messages }: ArtistSavesDeps): ArtistSaves {
  const store = createOptimisticStore<true>(Array.from(initialSavedIds, (id) => [id, true] as [string, true]))
  const saveFailed = messages?.saveFailed ?? DEFAULT_SAVES_MESSAGES.saveFailed
  const unsaveFailed = messages?.unsaveFailed ?? DEFAULT_SAVES_MESSAGES.unsaveFailed

  return {
    store,
    async toggleSave(artistId, after) {
      const willUnsave = store.get(artistId) === true
      const ok = await store.optimistic(artistId, willUnsave ? undefined : true, async () => {
        await after
        const res = await fetchImpl("/api/saves", buildSaveFetchInit(artistId, willUnsave))
        if (!res.ok) throw new Error("Server error")
      })
      if (!ok) toast.error(willUnsave ? unsaveFailed : saveFailed)
      return ok
    },
  }
}
