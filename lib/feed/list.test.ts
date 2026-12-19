import { describe, expect, it } from "vitest"
import { nextFeedList } from "./list"

const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `a${from + i}`)
const none = () => false
const all = () => true

describe("nextFeedList", () => {
  it("fills up to 20 and keeps the rest in reserve", () => {
    expect(nextFeedList([], ids(1, 39), all)).toEqual(ids(1, 20))
    expect(nextFeedList(ids(1, 3), ids(4, 30), all)).toEqual(ids(1, 20))
  })
  it("leaves a full list alone while 8 are unrated, whatever was rated", () => {
    expect(nextFeedList(ids(1, 20), ids(21, 19), (id) => Number(id.slice(1)) > 12)).toEqual(ids(1, 20))
  })
  it("below 8, the unrated ones lead a new list", () => {
    expect(nextFeedList(ids(1, 20), ids(21, 19), (id) => Number(id.slice(1)) > 13)).toEqual([...ids(14, 7), ...ids(21, 13)])
  })
  it("below 8 with nothing new, keeps the list", () => {
    expect(nextFeedList(ids(1, 20), [], none)).toEqual(ids(1, 20))
  })
  it("with low 0 it never starts a new list", () => {
    expect(nextFeedList(ids(1, 20), ids(21, 19), none, undefined, 0)).toEqual(ids(1, 20))
  })
  it("rating during a build does not drop anyone", () => {
    expect(nextFeedList(ids(1, 3), ids(4, 3), none)).toEqual(ids(1, 6))
  })
})
