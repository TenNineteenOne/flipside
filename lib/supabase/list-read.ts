/**
 * List reads: the one module that puts a list of values into a PostgREST `in` filter, and the keyset full read.
 *
 * The `in` list goes in the request URL, and hosted Supabase refuses a request whose URL and headers pass 16 KB
 * (supabase.com/docs/guides/troubleshooting/fixing-520-errors-in-the-database-rest-api-Ur5-B2; the local verify
 * stack's /rest/v1 proxy answers 431 at about 500 uuids). So a list is cut into chunks by its ENCODED length, not a
 * count: a uuid costs 39 bytes, a Cyrillic or CJK name up to 18 per character (#349, #352, defect 4 of review 3).
 *
 * Every value but a plain one (letters, digits, `_ . * -`) is quoted, with `"` and `\` escaped: postgrest-js `.in()` quotes only a value holding `,` `(` `)` and
 * escapes nothing, so an artist name with a quote or backslash broke the read (#352). PostgREST reads a plain value as
 * text, `null`, `true` and `1999` included (list-read.check.ts).
 */

/** Bytes of form-encoded values one request may carry: 200 uuids and some room. The rest of the URL and the headers fit in what is left of 16 KB. */
const MAX_LIST_BYTES = 9_000
/** Values per request at most, whatever their length. A by-name read can still pass PostgREST's 1000-row cap (up to 16 artists rows share a name): readIn reads such a chunk again in halves. */
const MAX_VALUES = 200
/** Chunk requests in flight at once: a long list must not open dozens of connections beside the rest of a build. */
const PARALLEL = 4
/** PostgREST's default max-rows cap; a plain select silently truncates past it. */
const PAGE_SIZE = 1000

type Failure = { message: string }
export type ListRead<T> = { data: T[]; error: Failure | null }

/** A uuid, a Spotify id: characters PostgREST reads as they are and the URL encoding keeps. */
const PLAIN = /^[\w.*-]+$/
const quote = (v: string) => (PLAIN.test(v) ? v : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
/**
 * Bytes as URLSearchParams writes the value (postgrest-js builds the URL with searchParams.append), plus the encoded
 * comma. PostgREST echoes the URL back in a Content-Location header with every non-ASCII byte escaped twice
 * (`%E5` → `%C3%A5`), and Node's fetch refuses response headers over 16 KB, so such a byte counts double.
 */
const cost = (v: string) => {
  if (PLAIN.test(v)) return v.length + 3
  const encoded = new URLSearchParams({ v: quote(v) }).toString().slice(2)
  return encoded.length + 3 * (encoded.match(/%[89A-F][0-9A-F]/g)?.length ?? 0) + 3
}

/**
 * `values` (repeats dropped) as `in` filter values, `(…)` each, sized to fit one request: use as
 * `.filter(column, "in", list)`. A write (`update … in`) uses this; a read uses `readIn`.
 */
export function inChunks(values: readonly string[]): string[] {
  return valueChunks(values).map(inList)
}

const inList = (chunk: readonly string[]) => `(${chunk.map(quote).join(",")})`

function valueChunks(values: readonly string[]): string[][] {
  const out: string[][] = []
  let chunk: string[] = []
  let bytes = 0
  for (const v of new Set(values)) {
    const c = cost(v)
    if (chunk.length > 0 && (chunk.length === MAX_VALUES || bytes + c > MAX_LIST_BYTES)) {
      out.push(chunk)
      chunk = []
      bytes = 0
    }
    chunk.push(v)
    bytes += c
  }
  if (chunk.length > 0) out.push(chunk)
  return out
}

/** The slice of a PostgREST select builder an `in` read needs. */
interface InQuery {
  filter(column: string, op: "in", value: string): PromiseLike<{ data: unknown[] | null; error: Failure | null }>
}

/**
 * Every row of `query()` whose `column` is one of `values`, one request per chunk, PARALLEL at a time. A chunk at the
 * row cap is read again in halves, so a by-name read of names with many rows each still lands. Never throws: rows
 * of every chunk that answered come back with the FIRST failure (a throw, or one value at the row cap, counts as one),
 * so a caller decides whether a partial read is a failed read. No values: no request.
 */
export async function readIn<T>(query: () => InQuery, column: string, values: readonly string[]): Promise<ListRead<T>> {
  const read = async (chunk: string[]): Promise<ListRead<unknown>> => {
    const r = await Promise.resolve(query().filter(column, "in", inList(chunk))).then(
      (r) => ({ data: r.data ?? [], error: r.error }),
      (err: unknown) => ({ data: [], error: { message: err instanceof Error ? err.message : String(err) } }),
    )
    // A full page may be cut short by PostgREST's row cap, and a name cut to one of its rows reads as settled.
    if (r.error || r.data.length < PAGE_SIZE) return r
    if (chunk.length === 1) return { data: [], error: { message: `in read hit the ${PAGE_SIZE}-row cap` } }
    const half = chunk.length >> 1
    const left = await read(chunk.slice(0, half))
    const right = await read(chunk.slice(half))
    return { data: [...left.data, ...right.data], error: left.error ?? right.error }
  }
  const chunks = valueChunks(values)
  const reads: ListRead<unknown>[] = []
  for (let i = 0; i < chunks.length; i += PARALLEL) reads.push(...(await Promise.all(chunks.slice(i, i + PARALLEL).map(read))))
  return { data: reads.flatMap((r) => r.data as T[]), error: reads.find((r) => r.error)?.error ?? null }
}

/** The slice of a PostgREST select builder keyset paging needs. */
interface KeysetQuery<T> {
  order(column: "id", opts: { ascending: boolean }): KeysetQuery<T>
  gt(column: "id", value: string): KeysetQuery<T>
  limit(n: number): PromiseLike<{ data: T[] | null; error: Failure | null }>
}

/**
 * Read EVERY row of a per-user query in PAGE_SIZE pages (#175 F16 — a heavy
 * Last.fm user easily has >1000 listened rows, and a truncated read silently
 * un-excludes the rest). Keyset paging on `id` (#175 R8): offset paging over
 * random-uuid order skips a row whenever an insert lands before the offset
 * mid-read. `query()` builds a fresh filtered select that includes `id`;
 * ordering, the `id > last` cursor and the limit are applied here. On a
 * mid-read page error the rows read so far are returned with the error —
 * callers already degrade that to "fewer exclusions" (logged by the caller).
 */
export async function readAllRows<T extends { id: string }>(
  query: () => KeysetQuery<T>,
  /** The log prefix of a failed page (most callers read exclusions). */
  label = "exclusions",
): Promise<ListRead<T>> {
  const rows: T[] = []
  let last: string | null = null
  for (;;) {
    let q = query().order("id", { ascending: true })
    if (last !== null) q = q.gt("id", last)
    const { data, error } = await q.limit(PAGE_SIZE)
    if (error) {
      console.error(`[${label}] page read failed after ${rows.length} rows: ${error.message}`)
      return { data: rows, error }
    }
    const page = data ?? []
    rows.push(...page)
    if (page.length < PAGE_SIZE) return { data: rows, error: null }
    last = page[page.length - 1].id
  }
}
