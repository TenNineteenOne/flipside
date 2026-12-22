"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"

/**
 * Browser Back restores a page from the router cache as it first loaded. Leaving after `state`
 * changed (compared by identity) drops that cache (router.refresh), so Back loads the page fresh.
 */
// shortcut: the refresh runs in the unmount, after the navigation, so it re-renders the NEXT page on the server (2 renders per leave, recorded in the back-after-change journey notes); refreshing earlier is discarded by the navigation or races the write, upgrade when a server-action cache invalidation is designed.
export function useRefreshOnLeave(state: unknown): void {
  const router = useRouter()
  const [loaded] = useState(() => state)
  const latest = useRef(state)
  useEffect(() => { latest.current = state })
  useEffect(() => () => { if (latest.current !== loaded) router.refresh() }, [loaded, router])
}
