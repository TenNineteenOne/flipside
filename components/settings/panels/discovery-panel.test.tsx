import { describe, it, expect, vi } from "vitest"
import { renderToString } from "react-dom/server"

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }))

import { DiscoveryPanel } from "./discovery-panel"

describe("DiscoveryPanel", () => {
  it("shows the 5-stop How famous? slider; Wander farther and the old knobs are gone", () => {
    const html = renderToString(<DiscoveryPanel initialFameLevel={2} />).replaceAll("<!-- -->", "")
    expect(html).toContain("How famous?")
    expect(html).toMatch(/type="range"[^>]*min="0" max="4" step="1"[^>]*aria-valuetext="Balanced"/)
    expect(html).toContain(">Balanced<")
    for (const gone of ["Wander", "How close to your taste?", 'role="switch"', "Popularity curve", "Extra obscure", "Deep discovery", "Regenerate", "hide if played"]) expect(html).not.toContain(gone)
  })
})
