"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { toast } from "sonner"
import { easternDay } from "@/lib/playlist/limit"
import type { PlaylistState } from "@/lib/playlist/state"
import { patchSettings } from "@/lib/settings/patch-settings"
import { useRefreshOnLeave } from "@/lib/hooks/use-refresh-on-leave"
import { useInSettingsPage, useSetting, useSettingsWriter } from "@/lib/hooks/use-settings-writer"
import { goToSignIn, postPlaylistSend } from "@/lib/client/playlist-send"

export interface PlaylistControls extends PlaylistState {
  setWeekly: (next: boolean) => void
  sending: boolean
  /** An update succeeded since this page opened. */
  justUpdated: boolean
  /** Make or update the playlist; true when it worked. `shown`: the artists on screen, so they don't read as new afterwards. */
  send: (shown?: string[]) => Promise<boolean>
}

const NONE: PlaylistState = { url: null, weekly: false, updatedAt: null, changed: false, artistIds: [], updatesLeft: null }

/**
 * The Thursday switch and the playlist button, shared by the Feed strip and the Settings panel.
 * The two are independent: neither one's request ever blocks the other.
 */
export function usePlaylist(initial: PlaylistState | null): PlaylistControls {
  const writer = useSettingsWriter()
  const weekly = useSetting(writer, "weeklyPlaylist", initial?.weekly ?? false)
  // Off the Settings page (the Feed's strip) a cached Settings page must not show the old switch (#349); on it, the provider refreshes.
  useRefreshOnLeave(useInSettingsPage() ? null : weekly)
  function setWeekly(next: boolean) {
    // Only the newest toggle's outcome is told: an older one's is out of date.
    void writer.set("weeklyPlaylist", next, () => patchSettings({ weeklyPlaylist: next })).then((r) => {
      if (!r?.newest) return
      if (r.ok) toast.success(next ? "Your playlist will update every Thursday" : "Thursday updates are off")
      else toast.error("Couldn't save the Thursday update. Try again.")
    })
  }

  const [made, setMade] = useState(initial ?? NONE)
  const [justUpdated, setJustUpdated] = useState(false)
  const [sending, setSending] = useState(false)
  /** The day `made.updatesLeft` is about: a tab left open overnight has its updates back. */
  const [leftDay, setLeftDay] = useState(() => easternDay())

  // Back restores a page from the router cache as it first loaded, with the old button. Drop that cache
  // when leaving after an update, or when one finishes after leaving.
  const router = useRouter()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => () => { if (justUpdated) router.refresh() }, [justUpdated, router])

  // A second send (Regenerate and update, pressed during an update) waits its turn: its Feed is newer.
  const queue = useRef({ last: Promise.resolve(false), waiting: 0 })
  function send(shown: string[] = []): Promise<boolean> {
    const q = queue.current
    q.waiting++
    setSending(true)
    q.last = q.last.then(() => run(shown)).finally(() => {
      if (--q.waiting === 0) setSending(false)
    })
    return q.last
  }
  async function run(shown: string[]): Promise<boolean> {
    const data = await postPlaylistSend({ toast, signIn: goToSignIn }, (refused) => {
      // The day's updates were used up on another device.
      if (refused.updatesLeft === 0) {
        setMade((m) => ({ ...m, updatesLeft: 0 }))
        setLeftDay(easternDay())
      }
    })
    if (!data?.playlistUrl) return false
    const { playlistUrl: url, trackCount, missingArtists } = data
    setMade((m) => ({
      ...m, url, updatedAt: data.updatedAt ?? null, changed: false,
      artistIds: [...(data.artistIds ?? []), ...shown], updatesLeft: data.updatesLeft ?? null,
    }))
    setLeftDay(easternDay())
    setJustUpdated(true)
    if (!mounted.current) router.refresh()
    toast.success(
      trackCount === undefined ? "Your playlist is ready" : `Playlist updated with ${trackCount} ${trackCount === 1 ? "song" : "songs"}`,
      missingArtists ? { description: `No songs found on Spotify for ${missingArtists} ${missingArtists === 1 ? "artist" : "artists"}.` } : undefined,
    )
    return true
  }

  const updatesLeft = leftDay === easternDay() ? made.updatesLeft : null
  return { ...made, updatesLeft, weekly, setWeekly, sending, justUpdated, send }
}
