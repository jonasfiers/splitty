import { useEffect, useRef, useState } from 'react'
import { Navigate } from 'react-router'
import client from '../api/client'
import PageHeader from '../components/PageHeader/PageHeader.jsx'
import { List, ListRow } from '../components/List/List.jsx'
import Icon from '../components/Icon/Icon.jsx'
import { useAuth } from '../context/AuthContext.jsx'
import { formatCurrency } from '../utils/currency.js'
import { answerInWords } from '../utils/askAnswer.js'
import { localToday } from '../utils/time.js'

// Ask Splitty (2026-12-17, admins only): questions about the user's own
// balances and expenses. The home model only works out what is asked;
// Splitty looks it up and utils/askAnswer.js puts it into words. Read-only.
const CLIENT_TIMEOUT_MS = 25000
const EXAMPLES = ['Who owes me money?', 'How much did we spend last month?', 'What was the most expensive thing this year?']
const CAN_DO = 'I can tell you who owes whom, how much was spent, and find expenses.'
const OTHER = {
  add: 'I can\'t add expenses yet. Open a group, tap +, and use “Type it as a sentence”.',
  other: `I can't help with that. ${CAN_DO}`,
}

// The conversation, kept while the app is open (so an expense opened from an
// answer leads back to it), in memory only, and only for who had it.
let kept = { userId: null, turns: [] }

export default function AskPage() {
  const { currentUser, askSplitty } = useAuth()
  const [turns, setTurns] = useState(() => (kept.userId === currentUser?.id ? kept.turns : [])) // { question, answer?, problem? }
  const [question, setQuestion] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(null)
  const end = useRef(null)

  useEffect(() => { kept = { userId: currentUser?.id, turns: turns.filter(t => t.answer || t.problem) } }, [turns, currentUser?.id])
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => { if (turns.length) end.current?.scrollIntoView({ block: 'end' }) }, [turns])

  if (!askSplitty) return <Navigate to="/admin" replace />

  const send = async (label, body) => {
    if (busy) return
    setBusy(true)
    setTurns(t => [...t, { question: label }])
    const abort = new AbortController()
    pending.current = abort
    const finish = result => setTurns(t => [...t.slice(0, -1), { question: label, ...result }])
    try {
      const { data } = await client.post('/admin/ask', { ...body, today: localToday() }, { timeout: CLIENT_TIMEOUT_MS, signal: abort.signal })
      finish({ answer: data })
    } catch (err) {
      if (err?.code === 'ERR_CANCELED') return
      const data = err?.response?.data
      finish({ problem: data?.message || data?.error || 'I can\'t be reached right now. Try again later.' })
    } finally {
      setBusy(false)
    }
  }

  // A follow-up ("and in November?") goes with what the last answer looked up.
  const ask = text => {
    const q = text.trim()
    if (q.length < 3 || busy) return
    setQuestion('')
    send(q, { question: q, previous: turns.findLast(t => t.answer?.query)?.answer.query })
  }
  const pick = (answer, option) => send(option.label, { previous: answer.query, pick: { field: answer.field, id: option.id } })

  return (
    <div className="ask">
      <PageHeader
        crumbs={[{ to: '/admin', label: 'Admin' }]} title="Ask Splitty" name="Ask Splitty"
        actions={turns.length ? [{ label: 'Clear', onClick: () => { pending.current?.abort(); setTurns([]) } }] : []}
      />
      <div className="ask-turns" role="log" aria-live="polite" aria-busy={busy}>
        {turns.length === 0 && (
          <div className="ask-start">
            <p>{CAN_DO} Ask in English or Dutch.</p>
            <div className="ask-options">
              {EXAMPLES.map(x => <button key={x} type="button" className="ask-option" onClick={() => ask(x)}>{x}</button>)}
            </div>
          </div>
        )}
        {turns.map((t, i) => (
          <div key={i} className="ask-turn">
            <p className="ask-question">{t.question}</p>
            {t.problem ? <p className="ask-answer ask-problem">{t.problem}</p>
              : t.answer ? <Answer answer={t.answer} onPick={i === turns.length - 1 && !busy ? pick : null} />
              : <p className="ask-answer ask-waiting">Looking it up…</p>}
          </div>
        ))}
        <div ref={end} className="ask-end" />
      </div>
      <form className="ask-form" onSubmit={e => { e.preventDefault(); ask(question) }}>
        <input
          value={question} onChange={e => setQuestion(e.target.value)} maxLength={300}
          placeholder="Ask about your expenses" aria-label="Your question" enterKeyHint="send" autoComplete="off"
        />
        <button type="submit" className="btn btn-primary" disabled={busy || question.trim().length < 3}>Ask</button>
      </form>
    </div>
  )
}

function Answer({ answer, onPick }) {
  if (answer.kind === 'ask') {
    return (
      <div className="ask-answer">
        <p>{answer.message}</p>
        {answer.options.length > 0 && onPick && (
          <div className="ask-options">
            {answer.options.map(o => <button key={o.id} type="button" className="ask-option" onClick={() => onPick(answer, o)}>{o.label}</button>)}
          </div>
        )}
      </div>
    )
  }
  if (OTHER[answer.kind]) return <p className="ask-answer">{OTHER[answer.kind]}</p>
  const { text, scope, rows } = answerInWords(answer)
  return (
    <div className="ask-answer">
      <p className="ask-text">{text}</p>
      {rows.length > 0 && (
        <List>
          {rows.map(r => (
            <ListRow
              key={r.key} to={r.to} title={r.title} meta={r.meta} chevron={!!r.to}
              aside={(
                <span className={`list-row-amt ${!r.sign ? '' : r.amount > 0 ? 'positive' : 'negative'}`.trim()}>
                  {r.sign && (r.amount > 0 ? '+' : '−')}{formatCurrency(r.sign ? Math.abs(r.amount) : r.amount, r.iso)}
                </span>
              )}
            />
          ))}
        </List>
      )}
      <p className="ask-scope"><Icon name="search" /> {scope}</p>
    </div>
  )
}
