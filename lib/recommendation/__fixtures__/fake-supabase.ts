/**
 * The one in-memory Supabase fake (unit tests). Use it only where tables are INPUT: rows the code reads to score,
 * choose or answer. It knows no unique key, foreign key, trigger or RPC body, so a test that asserts what is written,
 * or how a database error is answered, is a database check (`*.check.ts` through lib/feed-queue/check-kit.ts).
 *
 * NOT a general-purpose Supabase mock — it implements exactly the chainable
 * query surface its callers exercise:
 *
 *   .from(table)
 *     .select(cols)  — columns are ignored, except seed_artists' embedded `artists(name)` (see below)
 *       [.eq/.is/.not/.gt/.lt/.gte/.in/.or/.order(nullsFirst)/.limit/.range][.maybeSingle/.single]
 *     .insert(row | rows)[.select(cols).single()]
 *     .upsert(rows, { onConflict, ignoreDuplicates })
 *     .update(patch).eq(col, val)[.in/.lt]
 *     .delete().eq(col, val)
 *   .rpc(name, args)   — dispatched to the `rpcs` handlers passed in (optional)
 *
 * Every builder node is a thenable (implements `.then`), so both
 * `await query` and `query.then(cb)` resolve to `{ data, error }` — matching
 * the shapes the production code destructures. Rows live in a shared
 * `Map<table, Row[]>` so writes from one `.from()` call are visible to the
 * next (the orchestrators construct fresh clients but share one DB).
 */
import { randomUUID } from "node:crypto"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>
export type Tables = Record<string, Row[]>

export interface FakeSupabase {
  /** The value returned by the mocked `createServiceClient()`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any
  /** Live view of the in-memory tables (mutated by writes). */
  tables: Tables
  /** Every executed query, in order: table, op, and the last `.in()` values. */
  queries: Array<{ table: string; op: string; in?: unknown[] }>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RpcHandler = (args: any, tables: Tables) => { data?: unknown; error: { message: string } | null }

/** `(a,"b c",d)` → values; null when the list is malformed (a quote that ends mid-value). */
export function parsePostgrestList(list: string): string[] | null {
  const body = list.startsWith("(") && list.endsWith(")") ? list.slice(1, -1) : list
  const out: string[] = []
  let i = 0
  while (i <= body.length) {
    if (body[i] === '"') {
      let v = ""
      i++
      while (i < body.length && body[i] !== '"') {
        if (body[i] === "\\") i++
        v += body[i++] ?? ""
      }
      if (body[i] !== '"') return null
      i++
      if (i < body.length && body[i] !== ",") return null
      out.push(v)
    } else {
      const end = body.indexOf(",", i)
      out.push(body.slice(i, end === -1 ? body.length : end))
      i = end === -1 ? body.length : end
    }
    i++
  }
  return out
}

export function createFakeSupabase(
  initial: Tables = {},
  opts: {
    rpcs?: Record<string, RpcHandler>
    /**
     * Per-table failure injection: "error" → `{ error }` result, "throw" → rejected promise,
     * a function → `{ error }` for a select whose matching rows it accepts (fail one read of a shared table).
     */
    fail?: Record<string, "error" | "throw" | ((matching: Row[]) => boolean)>
  } = {},
): FakeSupabase {
  const queries: FakeSupabase["queries"] = []
  const tables: Tables = {}
  for (const k of Object.keys(initial)) tables[k] = initial[k].map((r) => ({ ...r }))
  const ensure = (t: string): Row[] => (tables[t] ??= [])

  function makeQuery(table: string) {
    const filters: Array<(r: Row) => boolean> = []
    let op: "select" | "insert" | "upsert" | "update" | "delete" = "select"
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let payload: any = null
    let conflictCols: string[] = []
    let ignoreDuplicates = false
    let single = false
    let maybeSingle = false
    const orderSpecs: Array<{ col: string; ascending: boolean; nullsFirst: boolean }> = []
    let limitN: number | null = null
    let rangeSpec: [number, number] | null = null
    let inVals: unknown[] | undefined
    let embedArtistName = false

    function matching(): Row[] {
      let rows = ensure(table).filter((r) => filters.every((f) => f(r)))
      if (orderSpecs.length) {
        rows = [...rows].sort((a, b) => {
          for (const { col, ascending, nullsFirst } of orderSpecs) {
            const av = a[col]
            const bv = b[col]
            if (av === bv) continue
            if (av == null || bv == null) return (av == null) === nullsFirst ? -1 : 1
            return (av < bv ? -1 : 1) * (ascending ? 1 : -1)
          }
          return 0
        })
      }
      if (limitN != null) rows = rows.slice(0, limitN)
      if (rangeSpec) rows = rows.slice(rangeSpec[0], rangeSpec[1] + 1)
      return rows
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    function run(): any {
      queries.push({ table, op, in: inVals })
      const failure = opts.fail?.[table]
      if (failure === "throw") throw new Error(`fake ${table} ${op} threw`)
      if (failure === "error" || (typeof failure === "function" && op === "select" && failure(matching()))) return { data: null, error: { message: `fake ${table} ${op} failed` } }
      const t = ensure(table)
      if (op === "select") {
        // PostgREST's max-rows cap: a select never returns more than 1000 rows.
        const rows = matching().slice(0, 1000)
        if (single) return { data: rows[0] ?? null, error: rows.length ? null : { message: "no rows" } }
        if (maybeSingle) return { data: rows[0] ?? null, error: null }
        // seed_artists' `artists(name)`: the roster row by artist_id, null for a pick with none.
        const embed = (r: Row) => {
          if (!embedArtistName || table !== "seed_artists") return {}
          const a = r.artist_id ? ensure("artists").find((x) => x.id === r.artist_id) : undefined
          return { artists: a ? { name: a.name } : null }
        }
        return { data: rows.map((r) => ({ ...r, ...embed(r) })), error: null }
      }
      if (op === "insert") {
        if (Array.isArray(payload)) {
          const rows = payload.map((p: Row) => ({ id: p.id ?? randomUUID(), ...p }))
          t.push(...rows)
          return { data: rows.map((r: Row) => ({ ...r })), error: null }
        }
        const row = { id: payload.id ?? randomUUID(), ...payload }
        t.push(row)
        if (single || maybeSingle) return { data: { ...row }, error: null }
        return { data: [{ ...row }], error: null }
      }
      if (op === "upsert") {
        for (const incoming of payload as Row[]) {
          const existing =
            conflictCols.length > 0
              ? t.find((r) => conflictCols.every((c) => r[c] === incoming[c]))
              : undefined
          if (existing) {
            if (!ignoreDuplicates) Object.assign(existing, incoming)
          } else {
            t.push({ id: incoming.id ?? randomUUID(), ...incoming })
          }
        }
        return { error: null }
      }
      if (op === "update") {
        const rows = matching()
        for (const r of rows) Object.assign(r, payload)
        return { data: rows.map((r) => ({ ...r })), error: null }
      }
      if (op === "delete") {
        tables[table] = t.filter((r) => !(filters.length > 0 && filters.every((f) => f(r))))
        return { error: null }
      }
      return { data: null, error: null }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      select(cols?: string) {
        embedArtistName = !!cols?.includes("artists(name)")
        return q
      },
      insert(row: Row) {
        op = "insert"
        payload = row
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      upsert(rows: Row | Row[], options: any = {}) {
        op = "upsert"
        payload = Array.isArray(rows) ? rows : [rows]
        conflictCols = String(options.onConflict ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
        ignoreDuplicates = !!options.ignoreDuplicates
        return q
      },
      update(patch: Row) {
        op = "update"
        payload = patch
        return q
      },
      delete() {
        op = "delete"
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      eq(col: string, val: any) {
        filters.push((r) => r[col] === val)
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      is(col: string, val: any) {
        filters.push((r) => (val === null ? r[col] === null || r[col] === undefined : r[col] === val))
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      not(col: string, cmp: string, val: any) {
        if (cmp === "is" && val === null) filters.push((r) => r[col] !== null && r[col] !== undefined)
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      gt(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] > val)
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      lt(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] < val)
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      gte(col: string, val: any) {
        filters.push((r) => r[col] != null && r[col] >= val)
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      in(col: string, vals: any[]) {
        // Through the wire format: postgrest-js quotes a value only when it holds , ( ) and escapes nothing, then
        // PostgREST parses the list. A value only matches if it survives that, as on the real server (#352).
        return q.filter(col, "in", `(${[...new Set(vals)].map((v) => (typeof v === "string" && /[,()]/.test(v) ? `"${v}"` : `${v}`)).join(",")})`)
      },
      /** Only `in`, with the list as PostgREST reads it: a quoted value ends at its first unescaped quote; a list it cannot read matches nothing (the whole chunk, as on the real server). */
      filter(col: string, op: string, list: string) {
        if (op !== "in") throw new Error(`fake supabase: filter op "${op}" is not supported`)
        const vals = parsePostgrestList(list)
        inVals = vals ?? []
        const set = new Set(vals ?? [])
        filters.push((r) => vals !== null && set.has(typeof r[col] === "string" ? r[col] : String(r[col])))
        return q
      },
      // PostgREST `or` filter — supports `col.is.null`, `col.not.is.null` and `col.{eq,lt,gt}.value` terms.
      or(expr: string) {
        const terms = expr.split(",").map((term) => {
          const [col, cmp, ...rest] = term.split(".")
          const val = rest.join(".")
          return (r: Row) =>
            cmp === "not" && val === "is.null"
              ? r[col] != null
              : cmp === "is" && val === "null"
              ? r[col] == null
              : r[col] != null &&
                (cmp === "eq" ? String(r[col]) === val : cmp === "lt" ? r[col] < val : cmp === "gt" ? r[col] > val : false)
        })
        filters.push((r) => terms.some((f) => f(r)))
        return q
      },
      order(col: string, opts: { ascending: boolean; nullsFirst?: boolean }) {
        orderSpecs.push({ col, ascending: opts.ascending, nullsFirst: opts.nullsFirst ?? !opts.ascending }) // Postgres's default
        return q
      },
      limit(n: number) {
        limitN = n
        return q
      },
      /** Inclusive offsets, like PostgREST `Range`. */
      range(from: number, to: number) {
        rangeSpec = [from, to]
        return q
      },
      maybeSingle() {
        maybeSingle = true
        return q
      },
      single() {
        single = true
        return q
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      then(resolve: (v: any) => any, reject?: (e: any) => any) {
        return Promise.resolve()
          .then(run)
          .then(resolve, reject)
      },
    }
    return q
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rpc = async (name: string, args: any) => {
    const handler = opts.rpcs?.[name]
    return handler ? { data: null, ...handler(args, tables) } : { data: null, error: { message: `no rpc ${name}` } }
  }

  return { client: { from: (t: string) => makeQuery(t), rpc }, tables, queries }
}
