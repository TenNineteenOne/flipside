/** The script's own rules, with stand-ins for pg_dump and pg_restore: no database is touched. */
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const SECRET = "pa ss(word$x"
const OLD = "flipside-2020-01-01T000000Z.dump"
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

function run({ dump = 'echo data > "${f}"', restore = 'echo "1; 0 1 TABLE DATA public users postgres"', mode = 0o600, extra = "" } = {}) {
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
  it("writes a dated dump, then removes only its own old ones; the password is in no argument", () => {
    const r = run()
    expect(r.status).toBe(0)
    expect(r.files.filter((f) => !OTHERS.includes(f))).toEqual([expect.stringMatching(/^flipside-\d{4}-\d\d-\d\dT\d{6}Z\.dump$/)])
    expect(r.files).not.toContain(OLD)
    expect(spawnSync("cat", [join(dir, "argv")], { encoding: "utf8" }).stdout).not.toContain("pa ss")
  })

  it.each([
    ["pg_dump fails part way", { dump: 'echo half > "${f}"; exit 1' }],
    ["the dump is empty", { dump: ': > "${f}"' }],
    ["the dump is unreadable", { restore: "exit 1" }],
    ["the dump has no users data", { restore: "echo nothing" }],
    ["the data is cut short", { restore: '[ "$1" = --list ] || exit 1; echo "TABLE DATA public users x"' }],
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
