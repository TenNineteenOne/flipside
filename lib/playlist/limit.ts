/** Playlist updates one person can make a day. `null` means no limit, everywhere, including the Regenerate box. */
export const DAILY_UPDATES: number | null = 5

/** The date in Eastern time (as a fixed offset, like latestWeekday in state.ts). */
export const easternDay = (now = Date.now()) => new Date(now - 4 * 3_600_000).toISOString().slice(0, 10)

export function updatesUsed(user: { playlist_day?: string | null; playlist_day_count?: number | null }, day = easternDay()): number {
  return user.playlist_day === day ? (user.playlist_day_count ?? 0) : 0
}

/** null: no limit. */
export const updatesLeft = (used: number): number | null => (DAILY_UPDATES === null ? null : Math.max(0, DAILY_UPDATES - used))
