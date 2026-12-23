"use client"

import { useState, type KeyboardEvent } from "react"
import { toast } from "sonner"
import { plural } from "@/lib/plural"
import { hexToRgba } from "@/lib/color-utils"
import { patchSettings, type PatchResult } from "@/lib/settings/patch-settings"
import { useSettingsWriter } from "@/lib/hooks/use-settings-writer"
import { sourceErrorText, type SourceStatus } from "@/lib/history/source-status"
import { MINT, LASTFM_RED, STATSFM_PURPLE } from "@/lib/settings/colors"

/** "connected · @me · 500 artists · updated Dec 20". UTC, so the server and the browser agree. */
function statusLine(username: string, status: SourceStatus | null): string {
  const parts = [status?.error && !status.at ? "no history yet" : "connected", `@${username}`]
  if (status?.at) {
    parts.push(plural(status.count, "artist"))
    parts.push(`updated ${new Date(status.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`)
  }
  return parts.join(" · ")
}

function SourceProblem({ status, label }: { status: SourceStatus | null; label: string }) {
  if (!status?.error) return null
  return <div style={{ fontSize: 11.5, lineHeight: 1.4, marginTop: 4, color: "var(--dislike)" }}>{sourceErrorText(status.error, label)}</div>
}

/**
 * One source username field: `draft` is the input, `saved` the last value the
 * server accepted. Blur saves when the draft differs from `saved` (not from
 * the initial prop — bob→alice→bob must save the second bob); a rejected
 * save leaves `saved` alone.
 */
function useSourceUsername(
  initial: string | null,
  initialStatus: SourceStatus | null,
  source: "lastfm" | "statsfm",
  label: string,
) {
  const [status, setStatus] = useState(initialStatus)
  const [draft, setDraft] = useState(initial ?? "")
  const [saved, setSaved] = useState(initial ?? "")
  const [saving, setSaving] = useState(false)
  const writer = useSettingsWriter()

  async function onBlur() {
    const trimmed = draft.trim()
    if (saving || trimmed === saved) return
    setSaving(true)
    let history: PatchResult["history"]
    const r = await writer.set(`${source}Username`, trimmed, async () => {
      ;({ history } = await patchSettings({ [`${source}Username`]: trimmed }))
    })
    setSaving(false)
    if (!r?.ok) {
      toast.error(r?.error instanceof Error ? r.error.message : `Failed to save ${label} username`)
      return
    }
    const pulled = history?.[source] ?? null
    setSaved(trimmed)
    setStatus(pulled)
    if (pulled?.error) toast.error(sourceErrorText(pulled.error, label))
    else toast.success(`${label} username saved`)
  }

  // Enter saves through blur, so there is one save path and Enter-then-blur can't send twice.
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur()
  }

  /** Sync acts on the saved name, so it waits for an edited one to be saved. */
  const canSync = saved.length > 0 && !saving && draft.trim() === saved

  return { draft, setDraft, saved, saving, canSync, status, setStatus, onBlur, onKeyDown }
}

interface ConnectedSourcesPanelProps {
  initialLastfmUsername: string | null
  initialStatsfmUsername: string | null
  initialLastfmStatus: SourceStatus | null
  initialStatsfmStatus: SourceStatus | null
}

export function ConnectedSourcesPanel({
  initialLastfmUsername,
  initialStatsfmUsername,
  initialLastfmStatus,
  initialStatsfmStatus,
}: ConnectedSourcesPanelProps) {
  const lastfm = useSourceUsername(initialLastfmUsername, initialLastfmStatus, "lastfm", "Last.fm")
  const statsfm = useSourceUsername(initialStatsfmUsername, initialStatsfmStatus, "statsfm", "stats.fm")
  const [syncingSource, setSyncingSource] = useState<null | "lastfm" | "statsfm">(null)

  // Status + Sync reflect what the server has, not an unsaved/rejected draft.
  const isConnected = lastfm.saved.length > 0
  const isStatsfmConnected = statsfm.saved.length > 0

  async function handleSync(source: "lastfm" | "statsfm") {
    if (syncingSource) return
    if (!(source === "lastfm" ? lastfm : statsfm).canSync) return
    setSyncingSource(source)
    try {
      const res = await fetch("/api/history/accumulate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source }),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string; history?: SourceStatus }
      if (data.history) (source === "lastfm" ? lastfm : statsfm).setStatus(data.history)
      if (!res.ok) throw new Error(data.error ?? "Sync failed")
      toast.success(`${source === "lastfm" ? "Last.fm" : "stats.fm"} sync complete`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed")
    } finally {
      setSyncingSource(null)
    }
  }

  return (
    <div>
      <div className="eyebrow" style={{ marginBottom: 10 }}>Connected sources</div>
      <div className="fs-card col gap-14">
        {/* Last.fm */}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 8,
              background: hexToRgba(LASTFM_RED, 0.12),
              color: "#ff6b6b",
              border: `1px solid ${hexToRgba(LASTFM_RED, 0.24)}`,
              display: "grid",
              placeItems: "center",
              fontSize: 16,
              fontWeight: 700,
              flexShrink: 0,
            }}
          >
            ♫
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>Last.fm</div>
            <div
              className="mono"
              style={{
                fontSize: 11,
                color: isConnected && !lastfm.status?.error ? MINT : "var(--text-muted)",
              }}
            >
              {isConnected
                ? statusLine(lastfm.saved, lastfm.status)
                : "not connected"}
            </div>
            <SourceProblem status={lastfm.status} label="Last.fm" />
            <div className="field" style={{ height: 40, marginTop: 8 }}>
              <input
                type="text"
                aria-label="Last.fm username"
                placeholder="your-lastfm-username"
                value={lastfm.draft}
                readOnly={lastfm.saving}
                onChange={(e) => lastfm.setDraft(e.target.value)}
                onBlur={lastfm.onBlur}
                onKeyDown={lastfm.onKeyDown}
              />
            </div>
          </div>
          <button
            className="btn btn-sm"
            onClick={() => handleSync("lastfm")}
            disabled={syncingSource !== null || !lastfm.canSync}
            style={{ flexShrink: 0, opacity: lastfm.canSync ? 1 : 0.4 }}
          >
            {syncingSource === "lastfm" ? "Syncing…" : "Sync now"}
          </button>
        </div>

        <div className="divider" />

        {/* stats.fm */}
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 34,
              height: 34,
              borderRadius: 8,
              background: hexToRgba(STATSFM_PURPLE, 0.12),
              color: STATSFM_PURPLE,
              border: `1px solid ${hexToRgba(STATSFM_PURPLE, 0.24)}`,
              display: "grid",
              placeItems: "center",
              fontSize: 15,
              flexShrink: 0,
            }}
          >
            📊
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 14, fontWeight: 600 }}>stats.fm</div>
            <div
              className="mono"
              style={{
                fontSize: 11,
                color: isStatsfmConnected && !statsfm.status?.error ? MINT : "var(--text-muted)",
              }}
            >
              {isStatsfmConnected
                ? statusLine(statsfm.saved, statsfm.status)
                : "not connected"}
            </div>
            <SourceProblem status={statsfm.status} label="stats.fm" />
            <div className="field" style={{ height: 40, marginTop: 8 }}>
              <input
                type="text"
                aria-label="stats.fm username"
                placeholder="your-statsfm-username"
                value={statsfm.draft}
                readOnly={statsfm.saving}
                onChange={(e) => statsfm.setDraft(e.target.value)}
                onBlur={statsfm.onBlur}
                onKeyDown={statsfm.onKeyDown}
              />
            </div>
          </div>
          <button
            className="btn btn-sm"
            onClick={() => handleSync("statsfm")}
            disabled={syncingSource !== null || !statsfm.canSync}
            style={{ flexShrink: 0, opacity: statsfm.canSync ? 1 : 0.4 }}
          >
            {syncingSource === "statsfm" ? "Syncing…" : "Sync now"}
          </button>
        </div>

        <div
          className="muted"
          style={{ fontSize: 11, lineHeight: 1.5, marginTop: 4 }}
        >
          We find artists like the ones you played most this past year, and skip the ones you already know. Updated every week.
          Usernames are stored encrypted.
        </div>
      </div>
    </div>
  )
}
