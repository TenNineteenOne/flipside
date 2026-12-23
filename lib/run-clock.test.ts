/** Every route's maxDuration literal (Next reads it from the source, so it cannot be computed) against the run clock's. */
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { MAX_DURATION_S, runClock } from "./run-clock"

const APP = join(__dirname, "..", "app")
const routeFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? routeFiles(join(dir, e.name)) : e.name === "route.ts" ? [join(dir, e.name)] : [])

/** route ("api/...") → the seconds its `export const maxDuration = N` says. */
const literals = Object.fromEntries(
  routeFiles(APP).flatMap((f) => {
    const m = readFileSync(f, "utf8").match(/^export const maxDuration = (\d+)\b/m)
    return m ? [[relative(APP, f).replace(/\/route\.ts$/, ""), Number(m[1])]] : []
  }),
)

describe("run clock", () => {
  it("assumes exactly the maxDuration each route declares, and knows every route that declares one", () => {
    expect(Object.keys(literals).length).toBeGreaterThan(5) // the scan found the routes
    expect(literals).toEqual(MAX_DURATION_S)
  })

  it("hands out absolute deadlines counted from the run's start, not from now", () => {
    const clock = runClock("api/cron/weekly-feed", 1_000_000)
    expect(clock.by(30_000)).toBe(1_000_000 + 270_000)
    expect(runClock("api/account", 0).by(0)).toBe(120_000)
  })

  it("is past a reserve once less than it is left", () => {
    const start = Date.now()
    expect(runClock("api/cron/weekly-feed", start).past(150_000)).toBe(false)
    expect(runClock("api/cron/weekly-feed", start - 151_000).past(150_000)).toBe(true)
  })
})
