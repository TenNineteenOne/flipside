import { createKeyedSerializer } from "@/lib/keyed-serializer"

/**
 * An optimistic keyed store: each key's shown value, its last confirmed one, and its requests in order.
 *
 *  - Optimistic: `optimistic` shows a value at once, even while an earlier request for the key is in flight.
 *  - Serialized: requests for one key run strictly in call order.
 *  - Rollback: when a request fails and no later one for the key is still queued, the shown value falls back to
 *    the last confirmed one. While later ones are queued it is left alone: it already shows the latest intent, and
 *    the last request to settle decides.
 *
 * Adapters own the write side (`OptimisticStore`) and hand out the read side (`StoreView`); React reads a view with
 * `useStoreSnapshot` (lib/hooks/use-store-snapshot.ts).
 */

/** Resolved by a `send` whose value was replaced by a newer one before it went out (see `optimistic`). */
export const REPLACED = "replaced" as const

/** The read side, for everyone outside the adapter that writes: what is shown now, and a change listener. */
export interface StoreView<V> {
  get(key: string): V | undefined
  snapshot(): ReadonlyMap<string, V>
  subscribe(listener: () => void): () => void
}

/** The write side, for the adapters that own one (artist-signals, settings-writer); they hand out the `StoreView`. */
export interface OptimisticStore<V> extends StoreView<V> {
  /** The last value the server confirmed for `key` (what it holds once every earlier request has settled). */
  confirmed(key: string): V | undefined
  /** Show `target` now; run `send` in per-key order; resolve to its success. */
  optimistic(key: string, target: V | undefined, send: () => Promise<void>): Promise<boolean>
  /**
   * `send` may resolve REPLACED: a newer value for the key took this one's place before it was sent. Nothing is
   * confirmed and nothing rolls back (the newer value's own outcome decides); resolves REPLACED.
   */
  optimistic(key: string, target: V | undefined, send: () => Promise<void | typeof REPLACED>): Promise<boolean | typeof REPLACED>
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

    // One body for both overloads: REPLACED comes back only from a send that can return it.
    optimistic: ((key: string, target: V | undefined, send: () => Promise<void | typeof REPLACED>) => {
      show(key, target)
      pending.set(key, (pending.get(key) ?? 0) + 1)
      return queue(key, async () => {
        let ok: boolean | typeof REPLACED = true
        try {
          if ((await send()) === REPLACED) ok = REPLACED
          else confirm(key, target)
        } catch {
          ok = false
        }
        const left = (pending.get(key) ?? 1) - 1
        if (left === 0) pending.delete(key)
        else pending.set(key, left)
        if (!ok && left === 0) show(key, confirmed.get(key))
        return ok
      })
    }) as OptimisticStore<V>["optimistic"],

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
