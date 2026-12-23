import { useSyncExternalStore } from "react"
import type { StoreView } from "@/lib/client/optimistic-store"

/** What `view` shows now (one map per change), re-rendering on each change. */
export function useStoreSnapshot<V>(view: StoreView<V>): ReadonlyMap<string, V> {
  return useSyncExternalStore(view.subscribe, view.snapshot, view.snapshot)
}
