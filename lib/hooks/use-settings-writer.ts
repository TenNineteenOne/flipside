"use client"

import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react"
import { createSettingsWriter, type SettingsWriter } from "@/lib/client/settings-writer"

const SettingsWriterContext = createContext<SettingsWriter | null>(null)

/**
 * The Settings page's one writer, for every panel under it. Leaving the page sends waiting values
 * at once (keepalive).
 */
export function SettingsWriterProvider({ initial, children }: { initial?: Iterable<[string, unknown]>; children: ReactNode }) {
  const [writer] = useState(() => createSettingsWriter(initial))
  useEffect(() => () => writer.flush(undefined, true), [writer])
  return createElement(SettingsWriterContext.Provider, { value: writer }, children)
}

/** The page's writer; outside Settings (the Feed's playlist strip, tests) a writer of its own. */
export function useSettingsWriter(): SettingsWriter {
  const shared = useContext(SettingsWriterContext)
  const [own] = useState(() => (shared ? null : createSettingsWriter()))
  return shared ?? own!
}

/** The shown value of one setting: the writer's, else `initial` (nothing set yet, or rolled back to it). */
export function useSetting<V>(writer: SettingsWriter, key: string, initial: V): V {
  const get = () => writer.store.get(key)
  return (useSyncExternalStore(writer.store.subscribe, get, get) ?? initial) as V
}
