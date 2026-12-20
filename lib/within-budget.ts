/** `p`'s value, or undefined if it hasn't settled within `ms`. The timer is always cleared. */
export function withinBudget<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}
