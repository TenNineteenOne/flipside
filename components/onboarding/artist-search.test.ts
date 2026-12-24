import { expect, it } from "vitest"
import { resolveFailure } from "./artist-search"

it("a resolve route that isn't answering is passing, not this artist failing (#291)", () => {
  expect([503, 404, 500].map(resolveFailure)).toEqual(["unavailable", "row", "row"])
})
