"use client"

import { toast } from "sonner"
import { PlatformPicker } from "@/components/settings/platform-picker"
import { patchSettings } from "@/lib/settings/patch-settings"
import { useSetting, useSettingsWriter } from "@/lib/hooks/use-settings-writer"
import type { MusicPlatform } from "@/lib/music-links"

interface PlatformPanelProps {
  initialMusicPlatform: MusicPlatform
}

export function PlatformPanel({ initialMusicPlatform }: PlatformPanelProps) {
  const writer = useSettingsWriter()
  const musicPlatform = useSetting(writer, "preferredMusicPlatform", initialMusicPlatform)

  function handleMusicPlatformChange(next: MusicPlatform) {
    if (next === musicPlatform) return
    void writer.set("preferredMusicPlatform", next, () => patchSettings({ preferredMusicPlatform: next })).then((r) => {
      if (r?.ok) toast.success("Saved")
      else toast.error("Failed to save preference")
    })
  }

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Where do you listen?</div>
      <div className="fs-card col gap-12">
        <PlatformPicker value={musicPlatform} onChange={handleMusicPlatformChange} />
      </div>
    </div>
  )
}
