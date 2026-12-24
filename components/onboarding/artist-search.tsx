"use client"

import { useEffect, useRef, useState } from "react"
import Image from "next/image"
import { Search, X } from "lucide-react"
import { artworkAt } from "@/lib/feed/artwork"

/** /api/onboarding/search ignores shorter queries; don't search or say "No artists found". */
const MIN_QUERY = 2

type SearchError =
  | "unauth"
  | "rate-limited"
  | "unavailable"
  | "network"
  | "unknown"

function errorMessage(kind: SearchError): string {
  switch (kind) {
    case "unauth": return "Please sign in again to search artists"
    case "rate-limited": return "Too many searches. Try again in a few seconds"
    case "unavailable": return "Search is temporarily unavailable"
    case "network": return "Network error. Check your connection"
    case "unknown": return "Couldn't search. Try again"
  }
}

/** What a refused resolve shows: a 503 is passing, so not the row's "couldn't add" (#291). */
export const resolveFailure = (status: number): "unavailable" | "row" => (status === 503 ? "unavailable" : "row")

export interface SpotifyArtist {
  id: string
  name: string
  genres: string[]
  imageUrl: string | null
  popularity: number
}

/**
 * A typeahead row. Cache hits are resolve-free (real Spotify id). Last.fm-only
 * suggestions carry `needsResolve` + `mbid` and a synthetic `lf:` id; selecting
 * one resolves a real Spotify id (cache/MusicBrainz) before it becomes a seed.
 */
type SearchSuggestion = SpotifyArtist & { needsResolve?: boolean; mbid?: string | null }

export interface ArtistSearchProps {
  selected: SpotifyArtist[]
  onAdd: (artist: SpotifyArtist) => void
  onRemove: (id: string) => void
  cap: number
  minForHint?: number
}

export function ArtistSearch({ selected, onAdd, onRemove, cap, minForHint = 3 }: ArtistSearchProps) {
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<SearchSuggestion[]>([])
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<SearchError | null>(null)
  const [degraded, setDegraded] = useState(false)
  // Per-row resolution state for Last.fm-only suggestions (one click at a time).
  const [resolvingId, setResolvingId] = useState<string | null>(null)
  const [resolveFailedId, setResolveFailedId] = useState<string | null>(null)
  const debounceRef = useRef<NodeJS.Timeout | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  // Select a suggestion. Cache hits add immediately; Last.fm-only suggestions
  // resolve a real Spotify id first (cache/MusicBrainz), and block + warn if
  // that fails — a seed can't persist without a valid id until the Stage-2 cut.
  async function handleSelect(suggestion: SearchSuggestion) {
    setResolveFailedId(null)
    setError(null)
    if (!suggestion.needsResolve) {
      onAdd({
        id: suggestion.id,
        name: suggestion.name,
        genres: suggestion.genres,
        imageUrl: suggestion.imageUrl,
        popularity: suggestion.popularity,
      })
      return
    }
    setResolvingId(suggestion.id)
    try {
      const res = await fetch("/api/onboarding/resolve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: suggestion.name, mbid: suggestion.mbid ?? null }),
      })
      if (res.ok) {
        const data = (await res.json()) as { id: string; name: string; imageUrl: string | null }
        onAdd({
          id: data.id,
          name: suggestion.name,
          genres: [],
          imageUrl: data.imageUrl ?? suggestion.imageUrl,
          popularity: 0,
        })
      } else if (resolveFailure(res.status) === "unavailable") {
        setError("unavailable")
      } else {
        setResolveFailedId(suggestion.id)
      }
    } catch {
      setResolveFailedId(suggestion.id)
    } finally {
      setResolvingId(null)
    }
  }

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current)
    abortRef.current?.abort()
    setResolveFailedId(null) // eslint-disable-line react-hooks/set-state-in-effect -- reset per query
    if (query.trim().length < MIN_QUERY) { setResults([]); setError(null); setDegraded(false); setSearching(false); return }

    debounceRef.current = setTimeout(async () => {
      const aborter = new AbortController()
      abortRef.current = aborter
      setSearching(true)
      setError(null)
      try {
        const res = await fetch(
          `/api/onboarding/search?q=${encodeURIComponent(query.trim())}`,
          { signal: aborter.signal },
        )
        // If the user typed again (or the component unmounted) between fetch
        // issue and resolution, this aborter has been superseded. Ignore the
        // response — the replacement fetch will set fresh state.
        if (aborter.signal.aborted) return
        if (res.ok) {
          const data = await res.json()
          if (aborter.signal.aborted) return
          setResults(data.artists ?? [])
          setDegraded(!!data.degraded)
          return
        }
        setDegraded(false)
        console.error("[artist-search]", res.status)
        if (res.status === 401) setError("unauth")
        else if (res.status === 429) setError("rate-limited")
        else if (res.status === 503) setError("unavailable")
        else setError("unknown")
      } catch (err) {
        if ((err as { name?: string } | null)?.name === "AbortError") return
        if (aborter.signal.aborted) return
        console.error("[artist-search] network", err)
        setError("network")
      } finally {
        if (!aborter.signal.aborted) setSearching(false)
      }
    }, 350)

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
      abortRef.current?.abort()
    }
  }, [query])

  const selectedIds = new Set(selected.map((a) => a.id))
  const atCap = selected.length >= cap

  return (
    <div className="col gap-10">
      {selected.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {selected.map((a) => (
            <div key={a.id} className="chip selected" style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span>{a.name}</span>
              <button
                type="button"
                onClick={() => onRemove(a.id)}
                aria-label={`Remove ${a.name}`}
                style={{ background: "none", border: 0, cursor: "pointer", color: "inherit", padding: 0, display: "flex" }}
              >
                <X size={11} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="field" style={{ height: 40, position: "relative" }}>
        <Search
          size={14}
          style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)", pointerEvents: "none" }}
        />
        <input
          type="text"
          placeholder="Search artists…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ paddingLeft: 32 }}
        />
      </div>
      {searching && !error && (
        <div className="mono muted" style={{ fontSize: 11 }}>Searching…</div>
      )}
      {error && (
        <div
          className="mono"
          style={{ fontSize: 11, color: "var(--danger, #f87171)" }}
          role="alert"
        >
          {errorMessage(error)}
        </div>
      )}
      {!error && degraded && results.length > 0 && (
        <div className="mono muted" style={{ fontSize: 11 }}>
          Showing cached results. Live search isn&rsquo;t answering
        </div>
      )}
      {!error && !searching && query.trim().length >= MIN_QUERY && results.length === 0 && (
        <div className="mono muted" style={{ fontSize: 11, textAlign: "center", padding: "12px 0" }}>
          No artists found for &ldquo;{query.trim()}&rdquo;. Try a different spelling
        </div>
      )}
      {results.length > 0 && (
        <div
          style={{
            maxHeight: 220,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 2,
            borderRadius: 10,
            border: "1px solid var(--border)",
            background: "var(--bg-card)",
          }}
        >
          {results.map((artist) => {
            const already = selectedIds.has(artist.id)
            const resolving = resolvingId === artist.id
            const failed = resolveFailedId === artist.id
            return (
              <button
                key={artist.id}
                type="button"
                disabled={already || atCap || resolvingId !== null}
                onClick={() => handleSelect(artist)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 10,
                  padding: "9px 12px",
                  background: already ? "rgba(139,92,246,0.08)" : "transparent",
                  border: 0,
                  cursor: already ? "default" : "pointer",
                  textAlign: "left",
                  borderBottom: "1px solid var(--border)",
                }}
              >
                {artist.imageUrl ? (
                  <Image src={artworkAt(artist.imageUrl, 32)} alt={artist.name} width={32} height={32} unoptimized style={{ borderRadius: 6, objectFit: "cover", flexShrink: 0 }} />
                ) : (
                  <div style={{ width: 32, height: 32, borderRadius: 6, background: "rgba(255,255,255,0.06)", flexShrink: 0 }} />
                )}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {artist.name}
                  </div>
                  {artist.genres[0] && (
                    <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)", textTransform: "uppercase" }}>
                      {artist.genres[0]}
                    </div>
                  )}
                </div>
                {already && (
                  <span style={{ fontSize: 11, color: "var(--accent)", flexShrink: 0 }}>added</span>
                )}
                {!already && resolving && (
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                    resolving…
                  </span>
                )}
                {!already && !resolving && failed && (
                  <span className="mono" style={{ fontSize: 11, color: "var(--danger, #f87171)", flexShrink: 0 }}>
                    couldn&rsquo;t add
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}
      {selected.length > 0 && selected.length < minForHint && (
        <div className="muted" style={{ fontSize: 11 }}>
          Add {minForHint - selected.length} more to use this path
        </div>
      )}
    </div>
  )
}
