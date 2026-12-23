/**
 * The build verdict: what an empty pipeline run means. Done, soften (rerun with the play threshold raised), fall back
 * to the cold-start artists, withhold that cold start (an outage over a queue the person has: it must not be swapped
 * for strangers, #349), keep that queue without an outage (a lesser failure), or an outage (#352). The one place that reads a run's counts as "a source is down": the soften
 * cascade (`runWithSoftening`), and through `BuildResult.sourceDown` the generate route's 503 and the weekly jobs'
 * "down". Pure.
 */

/** What one pipeline run counted. A stage the run never reached counts 0. */
export interface RunTallies {
  /** The run started from the curated cold-start artists. */
  coldStart: boolean
  /** Starting artists asked for their similar artists, and those whose lookup failed even when asked again. */
  seeds: number
  seedsFailed: number
  /** Similar-artist names that came back, known ones included. */
  names: number
  /** Names looked up (cache, then Last.fm getInfo), the lookups that threw, and the artists found, before the gate. */
  lookups: number
  lookupsFailed: number
  found: number
  /** Artists the gate let through into the pick. */
  picked: number
  /** Tier 1's preview lookups (iTunes), those that failed (not "no tracks"), and the artists it confirmed playable. */
  previews: number
  previewsFailed: number
  confirmed: number
  /** Tier-1 rows written, waiting rows re-queued (not in `written`), and whether the tier-1 write failed. */
  written: number
  requeued: number
  writeFailed: boolean
}

/** A run that counted nothing: no run at all. */
export const NO_TALLIES: RunTallies = {
  coldStart: false, seeds: 0, seedsFailed: 0, names: 0, lookups: 0, lookupsFailed: 0, found: 0, picked: 0,
  previews: 0, previewsFailed: 0, confirmed: 0, written: 0, requeued: 0, writeFailed: false,
}

/** The genre tags a start asked Last.fm for, and those that failed. */
export interface TagTallies {
  asked: number
  failed: number
}

/**
 * - "done": stop, with the last run.
 * - "soften": run the same starting artists again with the play threshold raised.
 * - "cold start": run the curated cold-start artists.
 * - "withhold": stop with the first run and report an outage; the cold start would replace a queue the person has.
 * - "keep": stop with the first run, no outage; the queue the person has stays rather than a generic cold start.
 * - "outage": stop with the last run and report an outage.
 */
export type BuildStep = "done" | "soften" | "cold start" | "withhold" | "keep" | "outage"

/**
 * The step after `runs` (the user's own run first, then a soften run, then the cold start; each a `RunTallies`).
 * `keepQueue`: the build would replace a queue that has cards. `waiting`: unrated cards are waiting in it (a list of
 * only rated cards has none, so it is not worth keeping unchanged). With no runs (the start found no starting artists),
 * `tags` decides between a cold start and withholding it.
 *
 * With a queue to keep, an empty build that saw failures never runs the generic cold start over it: failures that
 * explain the empty run (nothing found, at least half the lookups failed) withhold it as an outage (Regenerate 503, the
 * weekly job tries again); any lesser failure, where the lookups that failed could still have held the picks, keeps
 * the queue without an outage (Regenerate says its Feed is unchanged, the weekly job is done for the week), but only
 * while unrated cards are waiting in it: a queue of only rated cards gets the cold start. So a single blip
 * never answers 503, and a partial outage never swaps a good queue for strangers. With no failures the cold start runs.
 */
export function nextStep(runs: readonly RunTallies[], o: { keepQueue: boolean; waiting?: boolean; tags?: TagTallies }): BuildStep {
  if (runs.length === 0) {
    // Last.fm failed every genre tag and nothing else seeds the build: a generic cold-start Feed would replace their queue (#352).
    const tagsDown = !!o.tags && o.tags.asked > 0 && o.tags.failed === o.tags.asked
    if (!o.keepQueue || !o.tags || o.tags.failed === 0) return "cold start"
    return tagsDown ? "withhold" : o.waiting ? "keep" : "cold start"
  }
  const first = runs[0]
  const last = runs[runs.length - 1]
  // A failed write is not an empty pool (#175 R7), nor is an outage, nor a run that only re-queued: softening would
  // widen the filters for a database error, rerun into the same outage, or widen them over a quick Regenerate.
  // A run that wrote or re-queued is never an outage: a replacing build may already have set the old queue aside.
  if (last.written > 0 || last.requeued > 0) return "done"
  if (last.writeFailed || sourceDown(last)) return sourceDown(last) ? "outage" : "done"
  // The user's own lookups failed, so an empty cold start says nothing about their taste, unless it found names and
  // kept every one out: that is "nothing fits" (#352, #349).
  if (last.coldStart) return allFailed(first) && !keptOut(last) ? "outage" : "done"
  // Re-running seeds whose lookups all failed can only fail the same way: straight on to the cold start.
  if (runs.length === 1 && !allFailed(first)) return "soften"
  if (o.keepQueue && (failuresExplain(first) || failuresExplain(last))) return "withhold"
  if (o.keepQueue && o.waiting && (someFailed(first) || someFailed(last))) return "keep"
  return "cold start"
}

/** Is the build that ended on `step` an outage (`BuildResult.sourceDown`)? */
export const isOutage = (step: BuildStep) => step === "outage" || step === "withhold"

/**
 * The weekly Feed job's answer once the build is finished: "fresh" (the queue was replaced), "thin" (too little came
 * back: done for the week) or "down" (an outage, a failed background half, or the deadline cut it: tried again, #349).
 */
export function weeklyOutcome(o: { outage: boolean; failed: boolean; cut: boolean; fresh: boolean }): "fresh" | "thin" | "down" {
  return o.fresh ? "fresh" : o.outage || o.failed || o.cut ? "down" : "thin"
}

/** A source answered nothing, so an empty run is an outage, not "nothing eligible". */
function sourceDown(r: RunTallies): boolean {
  // The curated cold-start artists always have similar artists, or are in the name cache: none at all, or not one
  // name that could be looked up, means Last.fm is down or refusing us. The user's own run goes on to the cold start.
  if (r.coldStart && (r.names === 0 || lookupsDown(r))) return true
  // Tier 1 confirmed nothing while at least half its preview lookups failed: an outage, not one stray error.
  return r.confirmed === 0 && r.previewsFailed > 0 && r.previewsFailed * 2 >= r.previews
}

/**
 * Names came back, not one could be looked up, and at least half the lookups threw; nothing reached the pick (the
 * top-up's own lookups can still rescue a run whose first names all failed). Misses, or one throw among them, are not.
 */
const lookupsDown = (r: RunTallies) => r.picked === 0 && r.found === 0 && r.lookupsFailed > 0 && r.lookupsFailed * 2 >= r.lookups

/** Every starting artist's similar-artists lookup failed, or not one of their names could be looked up. */
const allFailed = (r: RunTallies) => (r.seeds > 0 && r.seedsFailed === r.seeds) || lookupsDown(r)

/** Some of an empty run's lookups failed: they could have held the picks. */
const someFailed = (r: RunTallies) => r.picked === 0 && (r.seedsFailed > 0 || r.lookupsFailed > 0)

/** The lookups found artists and the gate kept every one out. */
const keptOut = (r: RunTallies) => r.found > 0 && r.picked === 0

/**
 * Failures, not filtering, explain an empty run: nothing came back for the filters to keep out, and at least half of
 * the lookups of the stage it stopped at failed (its similar-artists lookups if it never got to look names up, else
 * those). One failed lookup among names that were found, or among misses, is not an outage (#349).
 */
function failuresExplain(r: RunTallies): boolean {
  if (r.lookups === 0) return r.names === 0 && r.seedsFailed > 0 && r.seedsFailed * 2 >= r.seeds
  return lookupsDown(r)
}
