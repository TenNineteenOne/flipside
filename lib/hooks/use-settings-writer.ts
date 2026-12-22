"use client"

import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { createSettingsWriter, flushOnPageHide, type SettingsWriter } from "@/lib/client/settings-writer"
import { useRefreshOnLeave } from "@/lib/hooks/use-refresh-on-leave"

const SettingsWriterContext = createContext<SettingsWriter | null>(null)

/**
 * The Settings page's one writer, for every panel under it. Leaving the page sends waiting values
 * at once (keepalive), and after any change drops the router cache, so Back doesn't show Settings
 * as first loaded, where the next genre pick would undo the earlier one (#349).
 */
export function SettingsWriterProvider({ initial, children }: { initial?: Iterable<[string, unknown]>; children: ReactNode }) {
  const [writer] = useState(() => createSettingsWriter(initial))
  useEffect(() => {
    const stop = flushOnPageHide(writer, window)
    return () => { stop(); writer.flush(undefined, true) }
  }, [writer])
  useRefreshOnLeave(useSyncExternalStore(writer.store.subscribe, writer.store.snapshot, writer.store.snapshot))
  return createElement(SettingsWriterContext.Provider, { value: writer }, children)
}

/** The page's writer; outside Settings (the Feed's playlist strip, tests) a writer of its own. */
export function useSettingsWriter(): SettingsWriter {
  const shared = useContext(SettingsWriterContext)
  const [own] = useState(() => (shared ? null : createSettingsWriter()))
  const writer = shared ?? own!
  // Under Settings the provider does this. Elsewhere (the Feed's strip) a cached Settings page must not show the old value (#349).
  const snapshot = useSyncExternalStore(writer.store.subscribe, writer.store.snapshot, writer.store.snapshot)
  useRefreshOnLeave(shared ? null : snapshot)
  return writer
}

/** The shown value of one setting: the writer's, else `initial` (nothing set yet, or rolled back to it). */
export function useSetting<V>(writer: SettingsWriter, key: string, initial: V): V {
  const get = () => writer.store.get(key)
  return (useSyncExternalStore(writer.store.subscribe, get, get) ?? initial) as V
}
