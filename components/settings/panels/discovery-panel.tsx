"use client"

import { toast } from "sonner"
import { patchSettings } from "@/lib/settings/patch-settings"
import { FAME_LEVELS, MAX_FAME_LEVEL } from "@/lib/settings/fame"
import { useSetting, useSettingsWriter } from "@/lib/hooks/use-settings-writer"

/** Quiet time after the last slider change before it is saved (drags, arrow-key runs, screen-reader swipes). */
export const FAME_SAVE_DEBOUNCE_MS = 400

/**
 * Discovery settings (#205, option I): "How famous?", a 5-stop slider. Applies to the next batch only.
 * Wander farther is always on, so it has no switch.
 */
export function DiscoveryPanel({ initialFameLevel }: { initialFameLevel: number }) {
  const writer = useSettingsWriter()
  const fame = useSetting(writer, "fameLevel", initialFameLevel)
  const pct = (fame / MAX_FAME_LEVEL) * 100
  // Saved from onChange (debounced), so every input method counts, including assistive tech that
  // changes the value without key or pointer events. Blur, or leaving the page, sends it at once.
  const change = (value: number) => {
    void writer.set("fameLevel", value, (keepalive) => patchSettings({ fameLevel: value }, { keepalive }), FAME_SAVE_DEBOUNCE_MS)
      .then((r) => { if (r && !r.ok) toast.error("Failed to save How famous?") })
  }
  const flush = () => writer.flush("fameLevel")

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Discovery</div>
      <div className="fs-card col gap-16">
        <div>
          <label htmlFor="fame-level" style={{ display: "block", fontSize: 14, fontWeight: 600, marginBottom: 4 }}>How famous?</label>
          <div style={{ fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em", marginBottom: 12 }}>{FAME_LEVELS[fame]}</div>
          <input
            id="fame-level"
            type="range"
            className="obs-slider"
            min={0}
            max={MAX_FAME_LEVEL}
            step={1}
            value={fame}
            aria-valuetext={FAME_LEVELS[fame]}
            onChange={(e) => change(Number(e.target.value))}
            onBlur={flush}
            style={{ background: `linear-gradient(to right, var(--accent) ${pct}%, rgba(255,255,255,0.10) ${pct}%)` }}
          />
          <div
            aria-hidden
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginTop: 8,
              fontFamily: "var(--font-mono)",
              fontSize: 10.5,
              color: "var(--text-muted)",
              textTransform: "uppercase",
              letterSpacing: "0.1em",
            }}
          >
            <span>underground</span>
            <span>anything</span>
          </div>
        </div>
      </div>
    </div>
  )
}
