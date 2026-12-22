/** PostgREST's default max-rows cap; a plain select silently truncates past it. */
const PAGE_SIZE = 1000

/** The slice of a PostgREST select builder keyset paging needs. */
interface KeysetQuery<T> {
  order(column: "id", opts: { ascending: boolean }): KeysetQuery<T>
  gt(column: "id", value: string): KeysetQuery<T>
  limit(n: number): PromiseLike<{ data: T[] | null; error: { message: string } | null }>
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
): Promise<{ data: T[]; error: { message: string } | null }> {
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
