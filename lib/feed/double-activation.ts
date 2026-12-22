/**
 * The window inside which a second activation counts as the same burst (a double tap/click or two
 * quick key presses). The Feed triage controller (lib/client/feed-triage.ts) and History use it.
 */
export const DOUBLE_ACTIVATION_MS = 350

/**
 * Where the control stays under the finger (a Snap card's More, Save; History's change button), the
 * second half of a double tap would undo the first. `key` names the control and artist; `last` is
 * the previous activation, ignored or not, so the taps of one burst never toggle.
 */
export function isRepeatActivation(last: { key: string; at: number } | null, key: string, now: number): boolean {
  return last !== null && last.key === key && now - last.at < DOUBLE_ACTIVATION_MS
}
