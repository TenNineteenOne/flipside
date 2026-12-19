import { expect, it } from "vitest"
import { isUnopened } from "./opened"

const at = "2026-12-19T12:00:00.000Z"
const ms = Date.parse(at)

it("a playlist is unopened until this version of it was opened on this device", () => {
  expect(isUnopened("u", at, null)).toBe(true)
  expect(isUnopened("u", at, `u|${ms}`)).toBe(false)
  expect(isUnopened("u", "2026-12-19T12:00:00+00:00", `u|${ms + 40}`)).toBe(false) // the database's time is a little earlier than the one shown right after
  expect(isUnopened("u", "2026-12-24T06:00:00.000Z", `u|${ms}`)).toBe(true) // Thursday's update
  expect(isUnopened("u", at, `other|${ms}`)).toBe(true) // another account on this device
  expect(isUnopened("u", at, "junk")).toBe(true)
  expect(isUnopened(null, null, null)).toBe(false)
})
