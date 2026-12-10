import { useEffect, useRef, useState } from 'react'
import client from '../../api/client'
import Sheet, { SheetActions } from '../Sheet/Sheet.jsx'
import Field from '../Field/Field.jsx'

// Expense from a sentence (2026-12-10, admins only): the user types or
// dictates one sentence ("I paid 42 for dinner with Anna"), the home model
// reads it (POST /admin/expense-from-sentence) and the expense form behind
// is filled in for them to check. Nothing is saved here.
//
// currencyIso: what an amount without a currency is in (the form's)
// sentence, onSentence: the text, kept by the form so it survives closing
// willReplace: the form already has something in it (the sentence
// replaces only what it says)
// onResult({ prefill, filled, flags }): a usable answer; the form fills in
// and closes the sheet
const UNAVAILABLE = 'The assistant isn\'t available right now. Fill in the form yourself.'
const CLIENT_TIMEOUT_MS = 25000

// This device's date as YYYY-MM-DD, for "yesterday" and "last Friday".
const localToday = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function SentenceSheet({ groupId, currencyIso, sentence, onSentence, willReplace, onResult, onClose }) {
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState(null) // { message, flags }
  const pending = useRef(null)

  // Closing the sheet (or the page) stops waiting for the answer.
  useEffect(() => () => pending.current?.abort(), [])

  const submit = async e => {
    e.preventDefault()
    if (reading || sentence.trim().length < 3) return
    setProblem(null)
    setReading(true)
    const abort = new AbortController()
    pending.current = abort
    try {
      const { data } = await client.post('/admin/expense-from-sentence', { groupId, sentence, currencyIso, today: localToday() }, { timeout: CLIENT_TIMEOUT_MS, signal: abort.signal })
      onResult(data)
    } catch (err) {
      if (err?.code === 'ERR_CANCELED') return
      const status = err?.response?.status
      const body = err?.response?.data
      // The model down or slow, or no answer at all: the form is there.
      if (!status || status === 503 || status === 504) setProblem({ message: UNAVAILABLE, flags: [] })
      else setProblem({ message: body?.message || body?.error || 'That didn\'t work. Fill in the form yourself.', flags: body?.flags ?? [] })
    } finally {
      if (pending.current === abort) pending.current = null
      setReading(false)
    }
  }

  const cancel = () => { pending.current?.abort(); setReading(false) }

  return (
    <Sheet title="Type it as a sentence" onClose={onClose}>
      <form onSubmit={submit} className="sentence-sheet">
        <p className="sheet-intro">
          Say who paid what and for whom, for example “I paid 42 for dinner with Bram yesterday”. You check the form before it is saved.
        </p>
        <Field label="Sentence" hint={willReplace ? 'Only what the sentence says is replaced in the form.' : undefined}>
          <textarea
            rows={3}
            value={sentence}
            onChange={e => onSentence(e.target.value)}
            maxLength={300}
            placeholder="Bram paid 18,50 for the taxi, split with me"
            enterKeyHint="send"
            disabled={reading}
            // Enter sends (a phone's dictation adds no newlines worth keeping).
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.form?.requestSubmit() } }}
            autoFocus
          />
        </Field>
        {problem && (
          <div className="error sentence-problem" role="alert">
            <p>{problem.message}</p>
            {problem.flags.length > 0 && <ul>{problem.flags.map((f, i) => <li key={i}>{f.message}</li>)}</ul>}
          </div>
        )}
        <SheetActions>
          {reading ? (
            <>
              <button type="button" className="btn btn-primary" disabled aria-busy="true">Reading…</button>
              <button type="button" className="btn btn-ghost" onClick={cancel}>Cancel</button>
            </>
          ) : (
            <>
              <button type="submit" className="btn btn-primary" disabled={sentence.trim().length < 3}>Fill in</button>
              <button type="button" className="btn btn-ghost" onClick={onClose}>Close</button>
            </>
          )}
        </SheetActions>
      </form>
    </Sheet>
  )
}
