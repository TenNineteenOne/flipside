/** What a history pull can end in. Safe to import from the client. */
export type SourceErrorCode = "not_found" | "private" | "empty" | "unavailable" | "storage"

export interface SourceStatus {
  /** When the last good pull ran; null when there has been none. */
  at: string | null
  /** Artists that pull saw. */
  count: number
  /** Set when the LATEST pull failed (an earlier good one may still be in use). */
  error?: SourceErrorCode
}

/** A source answered, and the answer says why there is no history. */
export class SourceError extends Error {
  constructor(readonly code: SourceErrorCode, message: string) {
    super(message)
    this.name = "SourceError"
  }
}

export function sourceErrorText(code: SourceErrorCode, label: string): string {
  switch (code) {
    case "not_found": return `${label} has no profile with that username.`
    case "private": return `That ${label} profile is private. Make it public, then sync again.`
    case "empty": return `No plays found on that ${label} profile. Check that it is public.`
    case "unavailable": return `${label} isn't answering. Try again in a few minutes.`
    case "storage": return `We couldn't save your ${label} history. Try again in a few minutes.`
    // A tab opened before a deploy can get a code it does not know: never show "undefined" (#352).
    default: return `We couldn't sync your ${label} history. Try again in a few minutes.`
  }
}

/** The lifetime list came, both recent ones failed: `plays` says whom the user knows, not what they play now. */
export class RecentPlaysError extends Error {
  constructor(readonly plays: Array<{ name: string; plays?: number; genres?: string[] }>) {
    super("no recent plays list")
  }
}
