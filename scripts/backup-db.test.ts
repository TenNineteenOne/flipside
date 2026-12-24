/** The script's own rules, with stand-ins for pg_dump and pg_restore: no database is touched. */
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const SECRET = "pa ss(word$x"
const dumpOf = (day: number) => `flipside-2020-01-0${day}T000000Z.dump`
const OLD = dumpOf(1)
const OTHERS = ["flipside-2020-01-01.dump", "notes-2020-01-01T000000Z.dump", "keep.txt"]

let dir: string
let dumps: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backup-db-"))
  dumps = join(dir, "dumps")
  mkdirSync(dumps)
  for (const f of [OLD, ...OTHERS]) writeFileSync(join(dumps, f), "x")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function stub(name: string, body: string) {
  writeFileSync(join(dir, name), `#!/usr/bin/env bash\necho "$0 $*" >> "${dir}/argv"\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

/** pg_restore: --list answers nothing; the full read answers the users table with these rows. */
const reads = (rows: string) => `[ "$1" = --list ] || printf '%s\\n' 'COPY public.users (id) FROM stdin;' ${rows} '\\.'`

function run({ dump = 'echo data > "${f}"', restore = reads("u1"), mode = 0o600, extra = "" } = {}) {
  stub("pg_dump", `for a in "$@"; do case $a in --file=*) f=\${a#--file=};; esac; done\n[ "$PGPASSWORD" = '${SECRET}' ] || exit 9\n${dump}`)
  stub("pg_restore", restore)
  const env = join(dir, "env")
  writeFileSync(env, `PGHOST=db.invalid\nPGUSER=u\nPGPASSWORD=${SECRET}\nPGDATABASE=d\nBACKUP_DIR=${dumps}\nPG_BIN=${dir}\n${extra}`)
  chmodSync(env, mode)
  const r = spawnSync("bash", ["scripts/backup-db.sh", env], { encoding: "utf8" })
  const output = r.stdout + r.stderr
  expect(output).not.toContain("pa ss")
  return { status: r.status, output, files: readdirSync(dumps).sort() }
}

const untouched = [OLD, ...OTHERS].sort()

describe.skipIf(process.platform !== "linux")("scripts/backup-db.sh", () => {
  it("writes a dated dump; the password is in no argument", () => {
    const r = run()
    expect(r.status).toBe(0)
    expect(r.files.filter((f) => !untouched.includes(f))).toEqual([expect.stringMatching(/^flipside-\d{4}-\d\d-\d\dT\d{6}Z\.dump$/)])
    expect(spawnSync("cat", [join(dir, "argv")], { encoding: "utf8" }).stdout).not.toContain("pa ss")
  })

  it("after a long gap, keeps old dumps while there are no more than 7", () => {
    for (const day of [2, 3]) writeFileSync(join(dumps, dumpOf(day)), "x")
    const r = run()
    expect(r.status).toBe(0)
    expect(r.files).toEqual(expect.arrayContaining([1, 2, 3].map(dumpOf)))
  })

  it("removes its own old dumps beyond the newest 7, and nothing else", () => {
    for (const day of [2, 3, 4, 5, 6, 7, 8]) writeFileSync(join(dumps, dumpOf(day)), "x")
    const r = run()
    expect(r.status).toBe(0)
    expect(r.files).not.toContain(dumpOf(1))
    expect(r.files).not.toContain(dumpOf(2))
    expect(r.files).toEqual(expect.arrayContaining([3, 4, 5, 6, 7, 8].map(dumpOf).concat(OTHERS)))
    expect(r.files).toHaveLength(7 + OTHERS.length)
  })

  it("removes a killed run's part file once it is a day old, not a fresh one", () => {
    const stale = `.${dumpOf(2)}.partial`
    const fresh = `.${dumpOf(3)}.partial`
    for (const f of [stale, fresh]) writeFileSync(join(dumps, f), "x")
    const dayAndMore = new Date(Date.now() - 25 * 3_600_000)
    utimesSync(join(dumps, stale), dayAndMore, dayAndMore)
    const r = run()
    expect(r.status).toBe(0)
    expect(r.files).not.toContain(stale)
    expect(r.files).toContain(fresh)
  })

  it.each([
    ["pg_dump fails part way", { dump: 'echo half > "${f}"; exit 1' }],
    ["the dump is empty", { dump: ': > "${f}"' }],
    ["the dump is unreadable", { restore: "exit 1" }],
    ["the dump has no users table", { restore: "echo nothing" }],
    ["the users table is empty", { restore: reads("") }],
    ["the data is cut short", { restore: reads("u1") + '; [ "$1" = --list ]' }],
    ["the env file is readable by others", { mode: 0o644 }],
    ["the env file has an unknown line", { extra: "PGPASWORD=pa ss(word\n" }],
    ["KEEP_DAYS is 0", { extra: "KEEP_DAYS=0\n" }],
    ["the folder is missing", { extra: "BACKUP_DIR=/nonexistent/x\n" }],
  ])("%s: exits non-zero and changes nothing in the folder", (_name, options) => {
    const r = run(options)
    expect(r.status).not.toBe(0)
    expect(r.files).toEqual(untouched)
  })
})
