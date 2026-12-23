/** Snap card swipe (PRD #182 "Snap behaviour details"): past 96px, or a flick past 40px faster than 500px/s. */
/** feed.css fades the verdict overlays in up to this offset. */
const SWIPE_THRESHOLD = 96
const FLICK_OFFSET = 40
const FLICK_VELOCITY = 500

/**
 * 1 = right ("more like this"), -1 = left ("less like this"), 0 = spring back.
 * A release flicked back against the drag faster than 500px/s cancels, even past the threshold.
 */
export function swipeDirection(offsetX: number, velocityX: number): 1 | -1 | 0 {
  if (Math.sign(velocityX) === -Math.sign(offsetX) && Math.abs(velocityX) > FLICK_VELOCITY) return 0
  if (offsetX > SWIPE_THRESHOLD || (offsetX > FLICK_OFFSET && velocityX > FLICK_VELOCITY)) return 1
  if (offsetX < -SWIPE_THRESHOLD || (offsetX < -FLICK_OFFSET && velocityX < -FLICK_VELOCITY)) return -1
  return 0
}

/** px/s over the last 100ms of the drag (framer-motion's PanSession rule, which swipeDirection was tuned on). */
export function velocity(trail: { x: number; t: number }[]) {
  const last = trail[trail.length - 1]
  let i = trail.length - 1
  while (i > 0 && last.t - trail[i].t <= 100) i--
  // A long hold before a flick: the pointer-down point would dilute the speed.
  if (i === 0 && trail.length > 2 && last.t - trail[0].t > 200) i = 1
  const dt = (last.t - trail[i].t) / 1000
  return dt > 0 ? (last.x - trail[i].x) / dt : 0
}

/** The release of a drag whose trail starts at pointer-down: the up point joins the trail, so a hold before letting go reads as still. */
export function release(trail: { x: number; t: number }[], up: { x: number; t: number }) {
  return swipeDirection(up.x - trail[0].x, velocity([...trail, up]))
}
