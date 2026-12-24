/**
 * The one client-side owner of POST /api/recommendations/generate: request,
 * response classification, toast copy, and the re-entry guard. Framework-free
 * (fetch / toast / storage / clock injected); `useFeedGeneration` is the thin
 * React adapter.
 *
 * Every caller reads the same `GenerateResult` and decides explicitly what
 * each `kind` means for it (e.g. the feed's top-up is silent, "Load more"
 * reports it; onboarding fires `generateAhead`, which the Feed loader listens to).
 */

import { settingsSaved } from "@/lib/client/settings-writer"
import { withinBudget } from "@/lib/within-budget"

export const GENERATE_URL = "/api/recommendations/generate"
/** The longest a build waits for a settings save on its way (#318). */
export const SAVED_WAIT_MS = 5_000

/** What the Feed says when a generate run found nothing new. */
export const NO_NEW_ARTISTS = "No new artists found. Try adding genres or artists in Settings."
/** What the Feed says when the server kept the queue because some music-source lookups failed (X-Feed-Kept). */
export const QUEUE_KEPT = "Couldn't reach the music source for new artists. Your Feed is unchanged."

export type GenerateKind =
  /** 2xx with new recs written. */
  | "ready"
  /** 2xx, nothing written yet but background fill still running (count:0 + pending). */
  | "in-flight"
  /** 2xx, count:0, nothing pending — the genuine "no new artists" case. */
  | "empty"
  /** 429 cooldown ("please wait") — a generation is already running. */
  | "cooldown"
  /** 429 "discovery queue is full" — recs already exist. */
  | "queue-full"
  | "unauthorized"
  /** 503 — upstream music service unavailable. */
  | "unavailable"
  /** Any other status, or a network failure (status 0). */
  | "error"

export interface GenerateBody {
  count?: number
  error?: string
  /** True when background work (tier-2 / secondary pool) is still running via after(). */
  pending?: boolean
}

export interface GenerateResult {
  kind: GenerateKind
  /** HTTP status; 0 when the request itself failed. */
  status: number
  /** True for any 2xx (ready / in-flight / empty). */
  ok: boolean
  body: GenerateBody
  /** Server error text, or the network error's message when status is 0. */
  error?: string
  /** Replace mode (X-Feed-Replaced): the old unrated queue was set aside, so the list read next is the new Feed (also with count 0). */
  replaced?: boolean
  /** X-Feed-Kept: nothing new because some music-source lookups failed, so the server kept the queue as it was. */
  kept?: boolean
}

/**
 * Classify a generate response. The 429 split is the only place the server's
 * message text is inspected (the route sends no machine-readable code).
 */
export function classifyGenerate(status: number, body: GenerateBody): GenerateKind {
  if (status === 401) return "unauthorized"
  if (status === 429) return (body.error ?? "").toLowerCase().includes("queue") ? "queue-full" : "cooldown"
  if (status === 503) return "unavailable"
  if (status >= 200 && status < 300) {
    if (body.count === 0) return body.pending ? "in-flight" : "empty"
    return "ready"
  }
  return "error"
}

/** Read + classify a generate Response. Never throws. */
export async function readGenerateResponse(res: Response): Promise<GenerateResult> {
  const body = (await res.json().catch(() => ({}))) as GenerateBody
  const replaced = res.headers?.get("X-Feed-Replaced")
  const kept = res.headers?.get("X-Feed-Kept") === "true"
  return { kind: classifyGenerate(res.status, body), status: res.status, ok: res.ok, body, error: body.error, ...(replaced && { replaced: replaced === "true" }), ...(kept && { kept }) }
}

/** POST generate and classify. Never throws: a network failure is `{kind:"error", status:0}`. */
export async function postGenerate(fetchImpl: typeof fetch = fetch, url = GENERATE_URL): Promise<GenerateResult> {
  try {
    return await readGenerateResponse(await fetchImpl(url, { method: "POST" }))
  } catch (err) {
    return { kind: "error", status: 0, ok: false, body: {}, error: err instanceof Error ? err.message : undefined }
  }
}

/**
 * Feed-loader decision: refresh the page, poll for an in-flight run, or show an error.
 * A thrown POST (status 0) polls too: iOS kills in-flight fetches when the tab
 * backgrounds, and the server run usually finished anyway.
 */
export function loaderAction(r: GenerateResult): { action: "refresh" } | { action: "poll" } | { action: "error"; message: string } {
  switch (r.kind) {
    case "ready":
    case "queue-full":
      return { action: "refresh" }
    case "in-flight":
    case "cooldown":
      return { action: "poll" }
    case "error":
      if (r.status === 0) return { action: "poll" }
      return { action: "error", message: r.error ?? "Generation failed" }
    case "empty":
      return {
        action: "error",
        message: NO_NEW_ARTISTS,
      }
    default:
      return {
        action: "error",
        message: r.error ?? "Generation failed",
      }
  }
}

/**
 * Poll GET /api/recommendations until recs appear ("ready"), `deadline` passes
 * ("timeout") or `isCancelled()` ("cancelled"). Never throws: a thrown fetch
 * (iOS backgrounding) or bad JSON is a transient miss and polling continues.
 */
export async function pollRecsUntilReady({
  deadline,
  intervalMs,
  isCancelled,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}: {
  deadline: number
  intervalMs: number
  isCancelled: () => boolean
  fetchImpl?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<unknown>
}): Promise<"ready" | "timeout" | "cancelled"> {
  while (!isCancelled() && now() < deadline) {
    await sleep(intervalMs)
    if (isCancelled()) return "cancelled"
    try {
      const res = await fetchImpl("/api/recommendations")
      if (!res.ok) continue
      const data = (await res.json().catch(() => ({}))) as { recommendations?: unknown[] }
      if ((data.recommendations?.length ?? 0) > 0) return isCancelled() ? "cancelled" : "ready"
    } catch {
      // transient — keep polling until the deadline
    }
  }
  return isCancelled() ? "cancelled" : "timeout"
}

/** An outage nobody heard (the loader never mounted) is old news after this long: the server's build cooldown. */
const HEAR_WITHIN_MS = 30_000
/** Onboarding's run: its outage message, if it ended in one, and when. Dropped once a loader has heard its answer. */
let ahead: Promise<{ outage?: string; at: number }> | null = null

/** Onboarding's build: posted as it leaves for /feed, where the loader hears if the music source was down (#236). */
export function generateAhead(fetchImpl?: typeof fetch): void {
  ahead = postGenerate(fetchImpl).then((r) => ({ outage: r.kind === "unavailable" ? (r.error ?? "Generation failed") : undefined, at: Date.now() }))
}

export type LoaderShows = { action: "refresh" } | { action: "error"; message: string }

/**
 * The Feed loader's run: post, then poll while another run builds, and `show` what came of it. That other run is usually
 * onboarding's, and polling never learns that it failed (#236): its outage message shows when it answers, also after the
 * poll gave up. If it had already failed, nothing is posted, so Try again meets no cooldown.
 */
export async function loadFirstFeed({
  isCancelled,
  show,
  timeoutMs,
  intervalMs,
  fetchImpl = fetch,
}: {
  isCancelled: () => boolean
  show: (next: LoaderShows) => void
  timeoutMs: number
  intervalMs: number
  fetchImpl?: typeof fetch
}): Promise<void> {
  const other = ahead
  let answered = false // this run has its answer: the other one has nothing more to say
  void other?.then(({ outage, at }) => {
    if (ahead === other) ahead = null // over, whether or not this screen is still there
    if (!outage || answered || isCancelled() || Date.now() - at > HEAR_WITHIN_MS) return
    answered = true
    show({ action: "error", message: outage })
  })
  if (other) await Promise.race([other, null]) // lets an answer that is already in be heard first
  if (answered || isCancelled()) return

  let next = loaderAction(await postGenerate(fetchImpl))
  if (next.action === "poll") {
    const outcome = await pollRecsUntilReady({
      deadline: Date.now() + timeoutMs,
      intervalMs,
      isCancelled: () => isCancelled() || answered,
      fetchImpl,
    })
    if (outcome === "cancelled") return
    // Not `answered`: a late outage still replaces this.
    if (outcome === "timeout") return show({ action: "error", message: "Still working on your feed. Refresh in a moment." })
    next = { action: "refresh" }
  }
  if (isCancelled()) return
  answered = true
  show(next)
}

export interface ToastLike {
  (message: string): void
  error: (message: string) => void
  success: (message: string) => void
}

/** Regenerate retries a cooldown 429 this often, until this long has passed (the server cooldown is 30s). */
export const REGEN_RETRY_MS = 3000
export const REGEN_RETRY_FOR_MS = 35_000

/** The toast when the request itself failed (status 0). A Regenerate's server usually finished; the Feed goes to look. */
const LOST = "Lost the connection. Try again."
const LOST_REPLACE = "Lost the connection. Looking for your new Feed."

export interface FeedGenerationDeps {
  fetchImpl?: typeof fetch
  /** Resolves once the settings saves on their way have landed: a build must not start on the old genres (#318). */
  saved?: () => Promise<unknown> | null
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
  toast: ToastLike
  /** Called whenever `generating` flips. */
  onGeneratingChange?: (generating: boolean) => void
}

export interface FeedGeneration {
  readonly generating: boolean
  /**
   * POST generate under the re-entry guard. Resolves null when a run was
   * already in flight. Unless `silent`, toasts the server's error text (or "Generation failed") on
   * failure, except 401, which the caller handles (redirect). `replace` regenerates: the server
   * swaps the unseen queue for a fresh batch (no queue cap), and a cooldown 429
   * is retried quietly for up to REGEN_RETRY_FOR_MS. A network failure (status 0) toasts `lost`
   * (default: plain words for the mode), not the browser's own message.
   */
  requestMore(opts?: { silent?: boolean; replace?: boolean; lost?: string }): Promise<GenerateResult | null>
  /**
   * Drop the guard without waiting for the in-flight run (component unmount).
   * Reports `generating` false now; the abandoned run no longer flips it when
   * it settles, and never toasts.
   */
  release(): void
}

export function createFeedGeneration({
  fetchImpl = fetch,
  saved = settingsSaved,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = Date.now,
  toast,
  onGeneratingChange,
}: FeedGenerationDeps): FeedGeneration {
  let generating = false
  let runId = 0

  // Synchronous guard: React state is batched, so a hair-trigger double-click
  // can slip past `disabled={generating}`; this blocks the second call instantly.
  function acquire(): number | null {
    if (generating) return null
    generating = true
    onGeneratingChange?.(true)
    return ++runId
  }
  function settle(id: number) {
    if (id !== runId) return
    generating = false
    onGeneratingChange?.(false)
  }

  return {
    get generating() {
      return generating
    },

    async requestMore({ silent = false, replace = false, lost } = {}) {
      const id = acquire()
      if (id === null) return null
      try {
        const wait = saved()
        if (wait) await withinBudget(wait, SAVED_WAIT_MS) // a save that hangs must not hold the build up for good
        const url = replace ? `${GENERATE_URL}?replace=true` : GENERATE_URL
        let r = await postGenerate(fetchImpl, url)
        const deadline = now() + REGEN_RETRY_FOR_MS
        while (replace && r.kind === "cooldown" && id === runId && now() < deadline) {
          await sleep(REGEN_RETRY_MS)
          if (id !== runId) break
          r = await postGenerate(fetchImpl, url)
        }
        // A released run (the page unmounted) stays quiet: its toast would
        // land on whatever page the user navigated to.
        if (!silent && id === runId && !r.ok && r.kind !== "unauthorized") {
          toast.error(r.status === 0 ? (lost ?? (replace ? LOST_REPLACE : LOST)) : (r.error ?? "Generation failed"))
        }
        return r
      } finally {
        settle(id)
      }
    },

    release() {
      runId++
      if (!generating) return
      generating = false
      onGeneratingChange?.(false) // else a StrictMode remount's "Generating…" sticks
    },
  }
}
