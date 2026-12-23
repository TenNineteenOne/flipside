"use client"

import Image from "next/image"
import Link from "next/link"
import { X, Bookmark, Share2 } from "lucide-react"
import { toast } from "sonner"
import { plural } from "@/lib/plural"
import { hexToRgba } from "@/lib/color-utils"
import { artworkAt } from "@/lib/feed/artwork"
import { resolveArtistColor } from "@/lib/color-utils"
import { useArtistSignals } from "@/lib/hooks/use-artist-signals"
import { useRefreshOnLeave } from "@/lib/hooks/use-refresh-on-leave"
import {
  PLATFORM_META,
  getArtistLink,
  getShareableArtistLink,
  type MusicPlatform,
} from "@/lib/music-links"
import { PlatformIcon } from "@/components/platform-icon"

export interface SavedArtistRow {
  artistId: string
  spotifyId?: string | null
  name: string
  genres: string[]
  imageUrl: string | null
  /** Stored colour (null when none); resolved via resolveArtistColor. */
  artistColor: string | null
}

interface SavedClientProps {
  artists: SavedArtistRow[]
  musicPlatform: MusicPlatform
}


export function SavedClient({ artists, musicPlatform }: SavedClientProps) {
  // Everything rendered on this page starts saved — the hook's optimistic
  // toggle + rollback + per-artist queue replaces the old removedIds state.
  const { savedIds, toggleSave } = useArtistSignals({
    initialSavedIds: artists.map((a) => a.artistId),
  })

  const visible = artists.filter((a) => savedIds.has(a.artistId))
  // Else Back shows the page as first loaded, an unsaved artist still listed.
  useRefreshOnLeave(savedIds)

  return (
    <div>
      <div className="page-head">
        <h1>Saved</h1>
        <span className="sub">{plural(visible.length, "artist")}</span>
      </div>

      {visible.length === 0 ? (
        <div
          style={{
            textAlign: "center",
            padding: "80px 20px",
            color: "var(--text-muted)",
          }}
        >
          <Bookmark size={32} style={{ margin: "0 auto 12px", display: "block", opacity: 0.4 }} />
          <div style={{ fontSize: 14 }}>
            Nothing saved yet.
          </div>
          <div style={{ marginTop: 16 }}>
            <Link
              href="/feed"
              className="btn"
              style={{ display: "inline-block", textDecoration: "none" }}
            >
              Go to your feed
            </Link>
          </div>
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))",
            gap: 12,
            marginTop: 8,
          }}
        >
          {visible.map((artist) => {
            const color = resolveArtistColor(artist.artistColor, artist.name)
            return (
              <div
                key={artist.artistId}
                style={{
                  position: "relative",
                  background: `linear-gradient(180deg, ${hexToRgba(color, 0.12)} 0%, var(--bg-card) 70%)`,
                  border: `1px solid ${hexToRgba(color, 0.22)}`,
                  borderRadius: 18,
                  overflow: "hidden",
                  display: "flex",
                  flexDirection: "column",
                  boxShadow: `0 8px 24px ${hexToRgba(color, 0.10)}`,
                }}
              >
                <div style={{ height: 120, position: "relative" }}>
                  {artist.imageUrl ? (
                    <Image
                      src={artworkAt(artist.imageUrl, 220)}
                      alt={artist.name}
                      fill
                      sizes="(max-width: 640px) 50vw, 220px"
                      style={{ objectFit: "cover" }}
                    />
                  ) : (
                    <div
                      style={{
                        width: "100%",
                        height: "100%",
                        background: `linear-gradient(135deg, ${hexToRgba(color, 0.4)}, ${hexToRgba(color, 0.15)})`,
                      }}
                    />
                  )}
                  <button
                    onClick={() => toggleSave(artist.artistId)}
                    aria-label={`Remove ${artist.name}`}
                    style={{
                      position: "absolute",
                      top: 8,
                      right: 8,
                      width: 30,
                      height: 30,
                      borderRadius: "50%",
                      background: "rgba(0,0,0,0.6)",
                      border: 0,
                      color: "#fff",
                      display: "grid",
                      placeItems: "center",
                      cursor: "pointer",
                    }}
                  >
                    <X size={14} />
                  </button>
                </div>

                <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 8, flex: 1 }}>
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontWeight: 700,
                        fontSize: 14,
                        lineHeight: 1.2,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {artist.name}
                    </div>
                    {artist.genres.length > 0 && (
                      <div
                        className="mono"
                        style={{
                          fontSize: 10.5,
                          color,
                          marginTop: 4,
                          textTransform: "uppercase",
                          letterSpacing: "0.1em",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                        }}
                      >
                        {artist.genres[0]}
                      </div>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: 6, marginTop: "auto" }}>
                    <a
                      href={getArtistLink(musicPlatform, {
                        artistId: artist.artistId,
                        spotifyId: artist.spotifyId ?? null,
                        artistName: artist.name,
                      })}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: hexToRgba(color, 0.12),
                        border: `1px solid ${hexToRgba(color, 0.25)}`,
                        display: "grid",
                        placeItems: "center",
                        color,
                      }}
                      title={`Open in ${PLATFORM_META[musicPlatform].label}`}
                    >
                      <PlatformIcon platform={musicPlatform} size={12} color={color} />
                    </a>
                    <button
                      onClick={() => {
                        const url = getShareableArtistLink(musicPlatform, {
                          artistId: artist.artistId,
                          spotifyId: artist.spotifyId ?? null,
                          artistName: artist.name,
                        })
                        navigator.clipboard.writeText(url)
                          .then(() => toast.success("Link copied!"))
                          .catch(() => toast.error("Couldn't copy link"))
                      }}
                      style={{
                        width: 28,
                        height: 28,
                        borderRadius: 8,
                        background: hexToRgba(color, 0.08),
                        border: `1px solid ${hexToRgba(color, 0.18)}`,
                        display: "grid",
                        placeItems: "center",
                        color,
                        cursor: "pointer",
                      }}
                      title="Copy link"
                    >
                      <Share2 size={12} />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
