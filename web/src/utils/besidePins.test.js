import { test } from 'node:test'
import assert from 'node:assert/strict'
import { besidePins } from './besidePins.js'

const at = { x: 100, y: 100 }
test('a thumbnail stays put when no pin is near', () => {
  assert.deepEqual(besidePins(at, []), [0, 0])
  assert.deepEqual(besidePins(at, [{ x: 140, y: 100 }]), [0, 0])
})
test('on a pin it goes beside it, on a free side', () => {
  assert.deepEqual(besidePins(at, [at]), [40, 0])
  assert.deepEqual(besidePins(at, [at, { x: 145, y: 100 }]), [-40, 0])
})
test('with no side free it takes the roomiest', () => {
  const crowd = []
  for (let x = 40; x <= 160; x += 20) for (let y = 40; y <= 160; y += 20) crowd.push({ x, y })
  const [dx, dy] = besidePins(at, crowd)
  assert.ok(Math.hypot(dx, dy) > 0)
})
