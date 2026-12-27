import test from 'node:test'
import assert from 'node:assert/strict'
import { dayKey, dayLabel, groupByDay } from './days.js'

const now = new Date(2026, 11, 27, 9, 0)

test('today and yesterday are named, other days get their date', () => {
  assert.equal(dayLabel('2026-12-27', now), 'Today')
  assert.equal(dayLabel('2026-12-26', now), 'Yesterday')
  assert.match(dayLabel('2026-12-25', now), /^Fri,? 25 Dec$/)
  assert.match(dayLabel('2026-12-28', now), /^Mon,? 28 Dec$/)
})

test('another year is spelled out, also for yesterday\'s neighbours in January', () => {
  assert.match(dayLabel('2025-12-31', now), /2025$/)
  const newYear = new Date(2027, 0, 1, 0, 30)
  assert.equal(dayLabel('2026-12-31', newYear), 'Yesterday')
  assert.match(dayLabel('2026-12-30', newYear), /2026$/)
})

test('no date has its own heading', () => {
  assert.equal(dayLabel('', now), 'No date')
})

test('yesterday is right just after midnight on the day the clocks change', () => {
  assert.equal(dayLabel('2026-10-24', new Date(2026, 9, 25, 23, 30)), 'Yesterday')
  assert.equal(dayLabel('2026-03-29', new Date(2026, 2, 30, 0, 30)), 'Yesterday')
})

test('items are grouped by day in the order they come', () => {
  const items = [{ d: '2026-12-27', n: 1 }, { d: '2026-12-27', n: 2 }, { d: '', n: 3 }, { d: '2026-12-01', n: 4 }]
  assert.deepEqual(groupByDay(items, i => i.d).map(([k, v]) => [k, v.map(i => i.n)]),
    [['2026-12-27', [1, 2]], ['', [3]], ['2026-12-01', [4]]])
  assert.deepEqual(groupByDay([], i => i.d), [])
})

test('a timestamp falls on this device\'s day', () => {
  assert.equal(dayKey(new Date(2026, 11, 27, 0, 5).getTime()), '2026-12-27')
  assert.equal(dayKey(new Date(2026, 11, 27, 23, 55).getTime()), '2026-12-27')
})
