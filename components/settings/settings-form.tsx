"use client"

import { AccountPanel } from "@/components/settings/panels/account-panel"
import { PlatformPanel } from "@/components/settings/panels/platform-panel"
import type { SourceStatus } from "@/lib/history/source-status"
import { ConnectedSourcesPanel } from "@/components/settings/panels/connected-sources-panel"
import { SeedsPanel } from "@/components/settings/panels/seeds-panel"
import { DiscoveryPanel } from "@/components/settings/panels/discovery-panel"
import { PlaylistPanel } from "@/components/settings/panels/playlist-panel"
import type { PlaylistState } from "@/lib/playlist/state"
import type { SpotifyArtist } from "@/components/onboarding/artist-search"
import type { MusicPlatform } from "@/lib/music-links"
import { SettingsWriterProvider } from "@/lib/hooks/use-settings-writer"
import { SEED_KEY } from "@/lib/client/settings-writer"

interface SettingsFormProps {
  initialFameLevel: number
  initialLastfmUsername: string | null
  initialStatsfmUsername: string | null
  initialLastfmStatus: SourceStatus | null
  initialStatsfmStatus: SourceStatus | null
  initialSelectedGenres: string[]
  initialSeedArtists: SpotifyArtist[]
  initialMusicPlatform: MusicPlatform
  /** null hides the panel (playlists not set up). */
  playlist: PlaylistState | null
}

export function SettingsForm({
  initialFameLevel,
  initialLastfmUsername,
  initialStatsfmUsername,
  initialLastfmStatus,
  initialStatsfmStatus,
  initialSelectedGenres,
  initialSeedArtists,
  initialMusicPlatform,
  playlist,
}: SettingsFormProps) {
  return (
    <SettingsWriterProvider initial={initialSeedArtists.map((a) => [SEED_KEY + a.id, a])}>
      <style>{`
        .obs-slider {
          -webkit-appearance: none;
          appearance: none;
          width: 100%;
          height: 4px;
          border-radius: 2px;
          outline: none;
          cursor: pointer;
        }
        /* The app's focus ring (globals.css :focus-visible), pushed out to clear the 16px thumb. */
        .obs-slider:focus-visible {
          outline: 2px solid var(--violet-ink);
          outline-offset: 8px;
        }
        .obs-slider::-webkit-slider-thumb {
          -webkit-appearance: none;
          width: 16px; height: 16px;
          border-radius: 50%;
          background: var(--accent);
          border: none;
          cursor: pointer;
        }
        .obs-slider::-moz-range-thumb {
          width: 16px; height: 16px;
          border-radius: 50%;
          background: var(--accent);
          border: none;
          cursor: pointer;
        }
      `}</style>

      <div>
        <div className="page-head">
          <h1>Settings</h1>
        </div>

        <div className="col gap-16" style={{ marginTop: 8 }}>
          {/* Discovery changes apply to the next batch; nothing is rebuilt (#205). */}
          <DiscoveryPanel initialFameLevel={initialFameLevel} />

          <SeedsPanel initialSelectedGenres={initialSelectedGenres} />

          <ConnectedSourcesPanel
            initialLastfmUsername={initialLastfmUsername}
            initialStatsfmUsername={initialStatsfmUsername}
            initialLastfmStatus={initialLastfmStatus}
            initialStatsfmStatus={initialStatsfmStatus}
          />

          <PlatformPanel initialMusicPlatform={initialMusicPlatform} />

          {playlist && <PlaylistPanel key={playlist.updatedAt ?? ""} {...playlist} />}

          <AccountPanel />
        </div>
      </div>
    </SettingsWriterProvider>
  )
}
