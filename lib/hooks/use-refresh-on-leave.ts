"use client"

import { useEffect, useRef, useState } from "react"
import { useRouter } from "next/navigation"

/**
 * Browser Back restores a page from the router cache as it first loaded. Leaving after `state`
 * changed (compared by identity) drops that cache (router.refresh), so Back loads the page fresh.
 */
export function useRefreshOnLeave(state: unknown): void {
  const router = useRouter()
  const [loaded] = useState(() => state)
  const latest = useRef(state)
  useEffect(() => { latest.current = state })
  useEffect(() => () => { if (latest.current !== loaded) router.refresh() }, [loaded, router])
}
