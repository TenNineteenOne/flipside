import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { DESKTOP_QUERY, NO_ROWS_QUERY, SHORT_QUERY, TABLET_QUERY } from "./breakpoints"

const read = (f: string) => fs.readFileSync(path.join(__dirname, "..", f), "utf8")
const FEED = read("components/feed/feed.css")
const SHELL = read("components/shell/shell.css")
const px = (query: string, dim: "width" | "height") => Number(new RegExp(`${dim} [<>]=? (\\d+)px`).exec(query)![1])
const media = (css: string) => [...css.matchAll(/@media ([^{]+)\{/g)].map((m) => m[1].trim())

const W = px(DESKTOP_QUERY, "width")
const H = px(DESKTOP_QUERY, "height")
const TW = px(TABLET_QUERY, "width")
const TH = px(TABLET_QUERY, "height")

/** Every way the two CSS files write the rules, from the TS constants. */
const FORMS = {
  desktop: DESKTOP_QUERY,
  notDesktop: `(width < ${W}px), (height < ${H}px)`,
  notDesktopOrTouch: `(hover: none), (width < ${W}px), (height < ${H}px)`,
  wideDesktop: `(width >= 1100px) and (height >= ${H}px)`,
  tablet: `(${TW}px <= width < ${W}px) and (height >= ${TH}px)`,
  notTablet: `(width < ${TW}px), (width >= ${W}px), (height < ${TH}px)`,
  desktopOrTablet: `${DESKTOP_QUERY}, ${TABLET_QUERY}`,
  short: SHORT_QUERY,
}

describe("breakpoints: the CSS copies match lib/breakpoints.ts", () => {
  it("every @media rule on height in feed.css and shell.css is one of the shared rules", () => {
    const onHeight = [...media(FEED), ...media(SHELL)].filter((q) => q.includes("height"))
    expect(onHeight.length).toBeGreaterThan(10)
    for (const q of onHeight) expect(Object.values(FORMS), q).toContain(q)
  })

  it("each rule is still written where the layouts need it", () => {
    const count = (css: string, q: string) => media(css).filter((m) => m === q).length
    expect(count(SHELL, FORMS.desktop)).toBe(2) // rail fill, avatar menu
    expect(count(SHELL, FORMS.notDesktop)).toBe(1) // top bar and tab bar
    expect(media(SHELL)).toContain(`(width >= ${W}px)`) // .shell-wide, at the rail's width
    expect(count(FEED, FORMS.desktop)).toBe(1)
    expect(count(FEED, FORMS.notDesktop)).toBe(2)
    expect(count(FEED, FORMS.tablet)).toBe(3)
    expect(count(FEED, FORMS.notTablet)).toBe(1)
    expect(count(FEED, FORMS.desktopOrTablet)).toBe(1)
    expect(count(FEED, FORMS.short)).toBe(2) // challenge and playlist lines, which the top-right toast relies on
  })

  it("NO_ROWS is never taller than the page height at which feed.css hides the preview rows", () => {
    // A page is never taller than the viewport, so below NO_ROWS the rows are always hidden.
    const hides = /@container ev-page \(height < (\d+)px\) \{\s*\.ev-feed \.ev-m-info > \.ev-tracks/.exec(FEED)
    expect(hides).not.toBeNull()
    expect(px(NO_ROWS_QUERY, "height")).toBeLessThanOrEqual(Number(hides![1]))
  })
})
