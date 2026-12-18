import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useLocation } from 'react-router'
import client from '../api/client'
import PageHeader from '../components/PageHeader/PageHeader.jsx'
import { List, ListRow } from '../components/List/List.jsx'
import Icon from '../components/Icon/Icon.jsx'
import Loading from '../components/Loading.jsx'
import CatAvatar from '../components/CatAvatar/CatAvatar.jsx'
import { useAuth } from '../context/AuthContext.jsx'
import { formatCurrency } from '../utils/currency.js'
import { answerInWords } from '../utils/askAnswer.js'
import { keepTurns, keptTurns } from '../utils/askChat.js'
import { localToday } from '../utils/time.js'

// Ask Splitty (2026-12-17; every signed-in user since 2026-12-18): questions about the user's own
// balances and expenses, and adding one by typing it. The home model only
// works out what is asked or said; Splitty looks it up and
// utils/askAnswer.js puts it into words. An expense opens in the normal form
// to check: only saving it there adds it.
//
// Opened from a group's expense form, location state `group` ({ id, name })
// is where an expense goes when the sentence names no other.
const CLIENT_TIMEOUT_MS = 45000 // an expense takes two model calls
const EXAMPLES = ['I paid 42 for dinner yesterday', 'Who owes me money?', 'How much did we spend last month?']
const CAN_DO = 'I can tell you who owes whom, how much was spent, find expenses, and add one if you type who paid what.'
const OTHER = `I can't help with that. ${CAN_DO}`
const NAPPING = 'Splitty’s cat is napping. Try again later.'

export default function AskPage() {
  const { currentUser, askSplitty, isAdmin } = useAuth()
  const [turns, setTurns] = useState(() => keptTurns(currentUser?.id))
  const [question, setQuestion] = useState('')
  const group = useLocation().state?.group
  const [busy, setBusy] = useState(false)
  const pending = useRef(null)
  const end = useRef(null)

  useEffect(() => { keepTurns(currentUser?.id, turns.filter(t => t.answer || t.problem)) }, [turns, currentUser?.id])
  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => { if (turns.length) end.current?.scrollIntoView({ block: 'end' }) }, [turns])

  // isAdmin is null until /admin/me has answered, and that answer also says whether Ask Splitty is on.
  if (isAdmin === null) return <Loading />
  if (!askSplitty) return <Navigate to="/groups" replace />

  const send = async (label, body) => {
    if (busy) return
    setBusy(true)
    const id = `${Date.now()}`
    setTurns(t => [...t, { id, question: label }])
    const abort = new AbortController()
    pending.current = abort
    const finish = result => setTurns(t => [...t.slice(0, -1), { id, question: label, ...result }])
    try {
      const { data } = await client.post('/ask', { ...body, groupId: group?.id, today: localToday() }, { timeout: CLIENT_TIMEOUT_MS, signal: abort.signal })
      finish({ answer: data })
    } catch (err) {
      if (err?.code === 'ERR_CANCELED') return
      const data = err?.response?.data
      // The model unreachable (503), or Splitty itself: the cat is napping.
      if (!err?.response || err.response.status === 503) finish({ problem: NAPPING, napping: true })
      else finish({ problem: data?.message || data?.error || 'Something went wrong. Try again.' })
    } finally {
      setBusy(false)
    }
  }

  // A follow-up ("and in November?") goes with what the last answer looked up.
  const ask = text => {
    const q = text.trim()
    if (q.length < 3 || busy) return
    setQuestion('')
    send(q, { question: q, previous: turns.findLast(t => t.answer?.query && t.answer.query.kind !== 'add')?.answer.query })
  }
  const pick = (answer, option) => send(option.label, { previous: answer.query, pick: { field: answer.field, id: option.id } })

  return (
    <div className="ask">
      <PageHeader
        crumbs={[{ to: '/groups', label: 'Home' }]} title="Ask Splitty" name="Ask Splitty"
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
          <div key={t.id} className="ask-turn">
            <p className="ask-question">{t.question}</p>
            {t.problem ? (
              <div className={`ask-answer ask-problem${t.napping ? ' ask-cat' : ''}`}>
                {t.napping && <CatAvatar state="napping" />}
                <p>{t.problem}</p>
              </div>
            )
              : t.answer ? <Answer turn={t} meId={currentUser?.id} onPick={i === turns.length - 1 && !busy ? pick : null} />
              : <div className="ask-answer ask-waiting ask-cat"><CatAvatar state="thinking" /><p>One moment…</p></div>}
          </div>
        ))}
        <div ref={end} className="ask-end" />
      </div>
      <form className="ask-form" onSubmit={e => { e.preventDefault(); ask(question) }}>
        <input
          value={question} onChange={e => setQuestion(e.target.value)} maxLength={300}
          placeholder={group?.name ? `Add to ${group.name}, or ask` : 'Ask, or add an expense'} aria-label="Your question or expense" enterKeyHint="send" autoComplete="off"
        />
        <button type="submit" className="btn btn-primary" disabled={busy || question.trim().length < 3}>Send</button>
      </form>
    </div>
  )
}

function Answer({ turn, meId, onPick }) {
  const { answer } = turn
  if (answer.kind === 'ask') {
    return (
      <div className="ask-answer">
        <p>{answer.message}</p>
        <Flags flags={answer.flags} />
        {answer.options.length > 0 && onPick && (
          <div className="ask-options">
            {answer.options.map(o => <button key={o.id} type="button" className="ask-option" onClick={() => onPick(answer, o)}>{o.label}</button>)}
          </div>
        )}
      </div>
    )
  }
  if (answer.kind === 'other') return <p className="ask-answer">{OTHER}</p>
  const { text, scope, rows } = answerInWords(answer, meId)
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
      <p className="ask-scope"><Icon name={answer.kind === 'add' ? 'receipt' : 'search'} /> <span>{scope}</span></p>
      {answer.kind === 'add' && (turn.added ? (
        <p className="ask-added"><Link to={turn.added}>Added. See the expense</Link></p>
      ) : <>
        <Flags flags={answer.flags} />
        <Link
          className="btn btn-primary ask-save" to={`/groups/${answer.group.id}/expenses/new`}
          state={{ prefill: answer.prefill, asked: { turnId: turn.id, filled: answer.filled, flags: answer.flags } }}
        >Check and save</Link>
      </>)}
    </div>
  )
}

// What a sentence said that could not be filled in.
const Flags = ({ flags }) => (flags?.length > 0 ? <ul className="sentence-flags">{flags.map((f, i) => <li key={i}>{f.message}</li>)}</ul> : null)
