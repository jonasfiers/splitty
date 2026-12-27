import { dayLabel } from '../../utils/days.js'

// One day of a list: its heading ("Today", "Sat 25 Oct") above a card of rows.
// Used with groupByDay (utils/days.js).
export default function DaySection({ day, children }) {
  return (
    <section className="day-section">
      <div className="section-label day-label">{dayLabel(day)}</div>
      {children}
    </section>
  )
}
