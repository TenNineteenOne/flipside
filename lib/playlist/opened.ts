"use client"

import { useSyncExternalStore } from "react"

/** localStorage key: the playlist last opened on this device and the version (update time) it had, "url|ms". */
const KEY = "flipside.playlist-opened"
/** The button stays this long after a click, so it doesn't vanish under the finger while Spotify opens. */
const HIDE_AFTER_MS = 1000

let memory: string | null = null // private mode: at least until the page closes
const listeners = new Set<() => void>()

function read(): string | null {
  try {
    return localStorage.getItem(KEY) ?? memory
  } catch {
    return memory
  }
}

/** True while this version of the playlist has not been opened; a later update makes it new again. */
export function isUnopened(url: string | null, updatedAt: string | null, stored: string | null): boolean {
  if (!url || !updatedAt) return false
  const [openedUrl, ms] = (stored ?? "").split("|")
  return openedUrl !== url || !(Number(ms) >= Date.parse(updatedAt))
}

export function markOpened(url: string, updatedAt: string | null): void {
  memory = `${url}|${updatedAt ? Date.parse(updatedAt) : 0}`
  try {
    localStorage.setItem(KEY, memory)
  } catch {
    // private mode: see `memory`
  }
  setTimeout(() => listeners.forEach((l) => l()), HIDE_AFTER_MS)
}

function subscribe(l: () => void) {
  listeners.add(l)
  window.addEventListener("storage", l) // opened in another tab
  return () => {
    listeners.delete(l)
    window.removeEventListener("storage", l)
  }
}

/** The server can't know, so it renders as opened and the button appears once the browser has taken over. */
export const useUnopened = (url: string | null, updatedAt: string | null): boolean =>
  useSyncExternalStore(subscribe, () => isUnopened(url, updatedAt, read()), () => false)
