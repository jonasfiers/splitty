import { localToday } from './time.js'

// Lists with one heading per day (Activity, a group's expenses).
// A day is a YYYY-MM-DD key; '' stands for "no date".

// The day a timestamp falls on, on this device.
export const dayKey = ts => localToday(new Date(ts))

// [[day, items], …] in the order the items come in.
export function groupByDay(items, keyOf) {
  const byDay = new Map()
  for (const item of items) {
    const key = keyOf(item)
    if (!byDay.has(key)) byDay.set(key, [])
    byDay.get(key).push(item)
  }
  return [...byDay]
}

// "Today", "Yesterday", "Sat 25 Oct", or "Sat 25 Oct 2025" for another year.
export function dayLabel(key, now = new Date()) {
  if (!key) return 'No date'
  if (key === localToday(now)) return 'Today'
  // By calendar day, not 24 hours back: a day is 23 or 25 hours when the clocks change.
  if (key === localToday(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12))) return 'Yesterday'
  const d = new Date(`${key}T12:00:00`)
  return d.toLocaleDateString('en-GB', {
    weekday: 'short', day: 'numeric', month: 'short',
    ...(d.getFullYear() !== now.getFullYear() && { year: 'numeric' }),
  })
}
