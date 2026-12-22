"use client"

import dynamic from "next/dynamic"

// Client-only and split out: LibraryEditor pulls in the genre picker tree
// (data/genres-picker.json, ~66 kB gzip), which shouldn't block Settings'
// first load. It maps saved tags to nodes on mount, so it must not mount
// before that data exists; loading the whole editor lazily keeps that true.
const LibraryEditor = dynamic(
  () => import("@/components/settings/library-editor").then((m) => m.LibraryEditor),
  {
    ssr: false,
    loading: () => (
      <div className="col gap-10" aria-busy="true">
        <div className="fs-skeleton" style={{ height: 36, borderRadius: 8 }} />
        <div className="fs-skeleton" style={{ height: 36, borderRadius: 8 }} />
      </div>
    ),
  },
)

/** The saved seed artists are in the page's settings writer (SettingsForm). */
export function SeedsPanel({ initialSelectedGenres }: { initialSelectedGenres: string[] }) {
  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Seeds</div>
      <div className="fs-card">
        <LibraryEditor initialGenreTags={initialSelectedGenres} />
      </div>
    </div>
  )
}
