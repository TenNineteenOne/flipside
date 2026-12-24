import { createOptimisticStore, REPLACED, type StoreView } from "@/lib/client/optimistic-store"

/** Key prefix of a seed artist: `seed:<artist id>`, value the artist (absent once removed). */
export const SEED_KEY = "seed:"

/** How one save went. `newest`: no newer value was set for its key while it ran. `error`: what `send` threw. */
export interface SaveOutcome {
  ok: boolean
  newest: boolean
  error?: unknown
}

/**
 * The one writer for Settings: every setting (fame, genres, platform, weekly playlist, each seed
 * artist, source usernames) is a key in one optimistic store (lib/client/optimistic-store).
 *
 *  - Optimistic: `set` shows the value at once; read it with `store.get(key) ?? <initial>`.
 *  - Ordered: saves of one key reach the server one at a time, in call order. Aborting a request
 *    doesn't stop a server that already has it, so an older save could otherwise land last (#349).
 *  - Debounced (`debounceMs`): the save waits for that much quiet. A newer value for the key in the
 *    meantime replaces it: nothing is sent for it and it resolves `undefined`.
 *  - Rollback: a failed save puts the key back to the last value the server confirmed (no value =
 *    the caller's initial one), unless a newer value for the key is waiting or queued: that one's
 *    own outcome decides.
 *  - `flush` sends waiting values now; on leaving the page with `keepalive`, so navigation can't cancel them.
 */
export interface SettingsWriter {
  store: StoreView<unknown>
  set(key: string, value: unknown, send: (keepalive: boolean) => Promise<unknown>, debounceMs?: number): Promise<SaveOutcome | undefined>
  /** Send the waiting value of `key` (default: every key) now. */
  flush(key?: string, keepalive?: boolean): void
  /** The page is closing: send every waiting value now (keepalive), not behind a save still in flight. */
  flushNow(): void
}

/** The settings a Feed build reads (genres, How famous?, seed artists). Not the platform, the Thursday switch or a username. */
const forBuild = (key: string) => key === "selectedGenres" || key === "fameLevel" || key.startsWith(SEED_KEY)
/** Saves of `forBuild` settings on their way to the server, from every writer on the page. */
const inFlight = new Set<Promise<unknown>>()
function track<T>(key: string, save: Promise<T>): Promise<T> {
  if (!forBuild(key)) return save
  const done = save.then(() => {}, () => {}).finally(() => inFlight.delete(done))
  inFlight.add(done)
  return save
}
/** Resolves once every build-setting save set so far (sent, queued or waiting out its debounce) has finished (either way); null when none is on its way, so a caller with nothing to wait for stays synchronous. A Feed build that follows a genre pick waits on it (#318). */
export const settingsSaved = (): Promise<unknown> | null => (inFlight.size ? Promise.all([...inFlight]) : null)

/** `direct`: the save was already sent (the page is closing); the queue waits for its outcome instead of sending it again. */
type Gate = { send: boolean; keepalive: boolean; direct?: Promise<unknown> }

export function createSettingsWriter(initial: Iterable<[string, unknown]> = []): SettingsWriter {
  const store = createOptimisticStore<unknown>(initial)
  const latest = new Map<string, number>()
  const waiting = new Map<string, { timer: ReturnType<typeof setTimeout>; open: (g: Gate) => void; send: (keepalive: boolean) => Promise<unknown> }>()

  function release(key: string, send: boolean, keepalive = false) {
    const w = waiting.get(key)
    if (!w) return
    waiting.delete(key)
    clearTimeout(w.timer)
    w.open({ send, keepalive })
  }

  return {
    store,
    async set(key, value, send, debounceMs = 0) {
      const id = (latest.get(key) ?? 0) + 1
      latest.set(key, id)
      release(key, false)
      const gate: Gate | Promise<Gate> = debounceMs > 0
        ? new Promise<Gate>((open) => waiting.set(key, { open, send, timer: setTimeout(() => release(key, true), debounceMs) }))
        : { send: true, keepalive: false }
      let error: unknown
      // Tracked whole: a save queued behind one of its key, or waiting out its debounce, counts too; a replaced one ends at once.
      const ok = await track(key, store.optimistic(key, value, async () => {
        const g = await gate
        if (!g.send) return REPLACED // replaced while waiting: nothing sent, nothing confirmed or rolled back
        await (g.direct ?? send(g.keepalive)).catch((e: unknown) => { error = e; throw e })
      }))
      return ok === REPLACED ? undefined : { ok, newest: latest.get(key) === id, ...(ok ? {} : { error }) }
    },
    flushNow() {
      // shortcut: a save still in flight may land after this one (the server has no write order), so an older genre list could win; upgrade with a sequence column on users.
      for (const [key, w] of [...waiting]) {
        waiting.delete(key)
        clearTimeout(w.timer)
        const direct = w.send(true)
        direct.catch(() => {}) // its outcome is read by the queue, which may not have reached it yet
        w.open({ send: true, keepalive: true, direct })
      }
    },
    flush(key, keepalive = false) {
      for (const k of key === undefined ? [...waiting.keys()] : [key]) release(k, true, keepalive)
    },
  }
}

/** Closing the tab runs no unmount: send waiting values (keepalive) on `pagehide`. Returns the stop function. */
export function flushOnPageHide(writer: SettingsWriter, page: EventTarget): () => void {
  const send = () => writer.flushNow()
  page.addEventListener("pagehide", send)
  return () => page.removeEventListener("pagehide", send)
}
