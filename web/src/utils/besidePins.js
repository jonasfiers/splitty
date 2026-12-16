// How far to move a map thumbnail, in pixels, so a plan's pin doesn't cover it:
// [0, 0] when nothing is in the way, else beside the pin, on the first side
// that is free (right, left, above, below, then the corners), or the roomiest
// one when none is. `at`: its point; `taken`: the points of the pins and of
// thumbnails already placed. A pin is 34 px across, a thumbnail 40.
const CLEAR = 36
const STEP = 40
const DIAGONAL = 30
const SIDES = [[STEP, 0], [-STEP, 0], [0, -STEP], [0, STEP],
  [DIAGONAL, -DIAGONAL], [-DIAGONAL, -DIAGONAL], [DIAGONAL, DIAGONAL], [-DIAGONAL, DIAGONAL]]

export function besidePins(at, taken) {
  const room = (dx, dy) => Math.min(Infinity, ...taken.map(p => Math.hypot(p.x - at.x - dx, p.y - at.y - dy)))
  if (room(0, 0) >= CLEAR) return [0, 0]
  let best = null, most = -1
  for (const [dx, dy] of SIDES) {
    const r = room(dx, dy)
    if (r >= CLEAR) return [dx, dy]
    if (r > most) { best = [dx, dy]; most = r }
  }
  return best
}
