// One command before every merge: npm run check (see AGENTS.md "Before merging").
// Runs types, lint, unit tests, `next build` and every browser journey, locally, and prints one
// PASS/FAIL line per step plus every FAIL line of the journeys. Exit code 1 if any step failed.
//
// - Types, lint and unit tests run side by side; the browser half follows, so load can't skew it.
// - Steps keep going after a failure, except journeys, which are skipped when the stack didn't start.
// - `next build` is the one `fv launch` makes (stand-in backend URL inlined); it is not run twice.
//   Unit tests run once, here: `npm run build` (Vercel) is untouched and still runs vitest itself.
// - Lock: the browser stack runs under `flock ~/.cache/flipside-verify.lock`, taken here for the
//   launch-to-stop span only. If the caller already holds that lock (e.g. `flock <lock> npm run check`),
//   set FLIPSIDE_LOCK_HELD=1 or this waits on itself forever. Nothing here is a wait loop on pgrep.
// - The stack is stopped in a finally block and on SIGINT/SIGTERM. If a stack already exists
//   (~/.cache/flipside-verify/run) it is someone else's: the check fails and never stops it.
// - The working tree must be clean; the commit checked is printed for quoting in a pull request.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const FV = ".claude/skills/verify-flipside/scripts/fv"
const JOURNEYS = ".claude/skills/verify-flipside/scripts/journeys.py"
const HOME = process.env.FLIPSIDE_VERIFY_HOME ?? join(homedir(), ".cache", "flipside-verify")
const LOCK = join(homedir(), ".cache", "flipside-verify.lock")
const out = (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" })
const git = (...args) => out("git", args).stdout.trim()

// --locked: the inner run, started under flock. It does the browser half only.
if (process.argv.includes("--locked")) {
  process.exit(await browserHalf())
}

const results = []
const record = (name, ok, note = "") => {
  results.push({ name, ok })
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${note ? `  ${note}` : ""}`)
}
// Output is held back and printed whole, so steps that run side by side don't mix.
const run = (name, cmd, args) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] })
    let text = ""
    child.stdout.on("data", (d) => (text += d))
    child.stderr.on("data", (d) => (text += d))
    child.on("error", (e) => (text += e.message))
    child.on("close", (status) => {
      console.log(`--- ${name}\n${text.trim()}`)
      record(name, status === 0)
      resolve()
    })
  })

const commit = git("rev-parse", "HEAD")
console.log(`checking commit ${commit} (${git("log", "-1", "--format=%s")})`)
const dirty = () => git("status", "--porcelain")
record("working tree matches the commit", dirty() === "", dirty() ? `uncommitted changes:\n${dirty()}` : "")

await Promise.all([
  run("types (tsc)", "npx", ["tsc", "--noEmit"]),
  run("lint (eslint)", "npx", ["eslint"]),
  run("unit tests (vitest)", "npx", ["vitest", "run"]),
])

mkdirSync(join(homedir(), ".cache"), { recursive: true })
const held = process.env.FLIPSIDE_LOCK_HELD === "1"
console.log(held ? "--- browser half (lock already held by the caller)" : `--- browser half (waiting for ${LOCK} if another agent has it)`)
const browser = held
  ? spawnSync("node", [process.argv[1], "--locked"], { stdio: "inherit" })
  : spawnSync("flock", [LOCK, "node", process.argv[1], "--locked"], { stdio: "inherit" })
// Inner exit code: 0 ok, 1 next build failed, 2 launch failed, 3 journeys failed, 4 another stack exists.
const code = browser.status ?? 99
record("next build (via fv launch)", code === 0 || code === 3, code === 4 ? "not run: another stack is running" : code === 2 ? "fv launch failed before the stack was up" : "")
record("browser journeys", code === 0, code === 1 || code === 2 || code === 4 ? "skipped: stack did not start" : "")

if (dirty() !== "" && results[0].ok) record("working tree still matches after the run", false, dirty())
if (git("rev-parse", "HEAD") !== commit) record("HEAD unchanged during the run", false)
const failed = results.filter((r) => !r.ok)
console.log(`\n${failed.length ? "CHECK FAILED" : "CHECK PASSED"} on ${commit}: ${results.length - failed.length}/${results.length} steps passed`)
process.exit(failed.length ? 1 : 0)

async function browserHalf() {
  const RUN = join(HOME, "run")
  if (existsSync(RUN)) {
    console.log(`FAIL  a browser stack already exists (${RUN}); it is not ours, so it was not touched`)
    return 4
  }
  process.env.FV_FAKES = "1" // fv launch starts the fake Last.fm/stats.fm/iTunes/Deezer; `journeys.py all` needs them (#287)
  let child = null
  let started = false
  const stop = () => {
    if (started) spawnSync(FV, ["stop"], { stdio: "inherit" })
    started = false
  }
  const sh = (cmd, args, capture = false) =>
    new Promise((resolve) => {
      child = spawn(cmd, args, { stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" })
      let stdout = ""
      child.stdout?.on("data", (d) => (stdout += d))
      child.on("close", (status) => resolve({ status, stdout }))
    })
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      child?.kill("SIGTERM")
      stop()
      process.exit(130)
    })
  }
  try {
    const failedBuild = join(HOME, "evidence", "last-failed-build.log")
    spawnSync("rm", ["-f", failedBuild])
    started = true // stop is safe even if launch died before creating the run dir
    if ((await sh(FV, ["launch"])).status !== 0) {
      if (existsSync(failedBuild)) {
        console.log(`FAIL  next build failed (log: ${failedBuild})`)
        return 1
      }
      console.log("FAIL  fv launch failed (logs: ~/.cache/flipside-verify/evidence/last-failed-launch/)")
      return 2
    }
    const j = await sh("python3", [JOURNEYS, "all"], true)
    mkdirSync(join(HOME, "evidence"), { recursive: true })
    const log = join(HOME, "evidence", `check-journeys-${Date.now()}.log`)
    writeFileSync(log, j.stdout)
    const lines = j.stdout.split("\n")
    const bad = lines.filter((l) => /^(FAIL|ERROR)\b/.test(l))
    console.log(lines.filter((l) => /^(=== |FAILED|ALL PASSED)/.test(l)).join("\n"))
    for (const l of bad) console.log(l)
    console.log(`journeys: ${bad.length} FAIL/ERROR lines; full log ${log}`)
    return j.status === 0 && bad.length === 0 ? 0 : 3
  } finally {
    stop()
  }
}
