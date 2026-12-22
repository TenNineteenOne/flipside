/**
 * The value of a PostgREST `in` filter for text, for `.filter(column, "in", inText(values))`.
 * `.in()` quotes a value holding `,` `(` `)` but does not escape a `"` or `\` inside it, so an artist name with
 * those broke the read (#352). Every value is quoted here, with both escaped.
 */
export const inText = (values: string[]): string =>
  `(${[...new Set(values)].map((v) => `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(",")})`
