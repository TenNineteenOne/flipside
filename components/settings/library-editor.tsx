"use client"

import { useMemo, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { ChevronDown, ChevronUp } from "lucide-react"
import type { GenreNode } from "@/lib/types"
import { GenrePicker, ALL_GENRES } from "@/components/onboarding/genre-picker"
import { ArtistSearch, type SpotifyArtist } from "@/components/onboarding/artist-search"
import { normalizeGenre } from "@/lib/genre/normalize"
import { MAX_SELECTED_GENRES, patchSettings } from "@/lib/settings/patch-settings"
import { useSetting, useSettingsWriter } from "@/lib/hooks/use-settings-writer"
import { SEED_KEY } from "@/lib/client/settings-writer"

const GENRE_CAP = MAX_SELECTED_GENRES
const ARTIST_CAP = 200
const GENRE_SAVE_DEBOUNCE_MS = 400

// Build a normalized-key lookup so "indie-rock", "Indie Rock", and "indie_rock"
// all resolve to the same node. Survives format drift between the stored tag
// format and the tree's lastfmTag format.
export function buildTagLookup(nodes: GenreNode[], acc = new Map<string, GenreNode>()): Map<string, GenreNode> {
  for (const node of nodes) {
    if (node.lastfmTag) {
      const key = normalizeGenre(node.lastfmTag)
      if (key && !acc.has(key)) acc.set(key, node)
    }
    if (node.children.length) buildTagLookup(node.children, acc)
  }
  return acc
}

export interface LibraryEditorProps {
  initialGenreTags: string[]
}

/** Genres and seed artists. The saved seed artists come from the page's writer (SettingsForm). */
export function LibraryEditor({ initialGenreTags }: LibraryEditorProps) {
  const tagLookup = useMemo(() => buildTagLookup(ALL_GENRES), [])
  const writer = useSettingsWriter()
  const genreTags = useSetting(writer, "selectedGenres", initialGenreTags)
  // A tag the genre tree no longer has is left out here, and goes from the account with the next genre change (#285).
  const genres = useMemo(() => genreTags.flatMap((tag) => tagLookup.get(normalizeGenre(tag)) ?? []), [genreTags, tagLookup])
  // Seed artists are the writer's keys `seed:<id>`, in add order.
  const snapshot = useSyncExternalStore(writer.store.subscribe, writer.store.snapshot, writer.store.snapshot)
  const artists = useMemo(
    () => [...snapshot].flatMap(([k, v]) => (k.startsWith(SEED_KEY) && v ? [v as SpotifyArtist] : [])),
    [snapshot],
  )
  const [genresOpen, setGenresOpen] = useState(false)
  const [artistsOpen, setArtistsOpen] = useState(false)

  function toggleGenre(node: GenreNode) {
    const has = genres.some((g) => g.id === node.id)
    const next = has ? genres.filter((g) => g.id !== node.id) : genres.length < GENRE_CAP ? [...genres, node] : genres
    if (next === genres) return
    // Each save carries the whole list; one that fails while a newer one waits is carried by it.
    const tags = next.map((g) => g.lastfmTag)
    void writer.set("selectedGenres", tags, (keepalive) => patchSettings({ selectedGenres: tags }, { keepalive }), GENRE_SAVE_DEBOUNCE_MS)
      .then((r) => { if (r && !r.ok) toast.error("Couldn't save genres") })
  }

  async function seed(id: string, artist: SpotifyArtist | undefined, req: () => Promise<Response>, failed: string) {
    // Per artist, in tap order: a quick add-then-remove must not let the DELETE reach the server first.
    // A failure puts back only this artist: a snapshot of the whole list would drop adds made meanwhile.
    const r = await writer.set(SEED_KEY + id, artist, async () => {
      if (!(await req()).ok) throw new Error(failed)
    })
    if (r && !r.ok) toast.error(failed)
  }

  function addArtist(artist: SpotifyArtist) {
    if (artists.some((a) => a.id === artist.id) || artists.length >= ARTIST_CAP) return
    void seed(artist.id, artist, () => fetch("/api/settings/seed-artists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        artists: [{ id: artist.id, name: artist.name, imageUrl: artist.imageUrl }],
      }),
    }), "Couldn't add artist")
  }

  function removeArtist(id: string) {
    if (!artists.some((a) => a.id === id)) return
    void seed(id, undefined, () => fetch(`/api/settings/seed-artists?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    }), "Couldn't remove artist")
  }

  return (
    <>
      <Collapsible
        title="Artists"
        count={artists.length}
        open={artistsOpen}
        onToggle={() => setArtistsOpen((v) => !v)}
      >
        <ArtistSearch
          selected={artists}
          onAdd={addArtist}
          onRemove={removeArtist}
          cap={ARTIST_CAP}
          minForHint={0}
        />
      </Collapsible>

      <Collapsible
        title="Genres"
        count={genres.length}
        open={genresOpen}
        onToggle={() => setGenresOpen((v) => !v)}
      >
        <GenrePicker selected={genres} onToggle={toggleGenre} cap={GENRE_CAP} />
      </Collapsible>
    </>
  )
}

function Collapsible({
  title,
  count,
  open,
  onToggle,
  children,
}: {
  title: string
  count: number
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div style={{ padding: 0, overflow: "hidden", background: "transparent", border: 0 }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 12,
          width: "100%",
          padding: "6px 0",
          background: "none",
          border: 0,
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}>
            {title}
            {count > 0 && (
              <span
                className="mono"
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "1px 6px",
                  borderRadius: 4,
                  background: "rgba(139,92,246,0.2)",
                  color: "var(--accent)",
                }}
              >
                {count}
              </span>
            )}
          </div>
        </div>
        <div style={{ color: "var(--text-faint)", flexShrink: 0 }}>
          {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </div>
      </button>

      {open && <div style={{ paddingTop: 10 }}>{children}</div>}
    </div>
  )
}
