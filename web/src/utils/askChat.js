// The Ask Splitty conversation (pages/AskPage.jsx), kept while the app is
// open so an expense opened from it leads back to it: in memory only, and
// only for who had it. Turns: { id, question, answer?, problem?, added? }.
let kept = { userId: null, turns: [] }

export const keepTurns = (userId, turns) => { kept = { userId, turns } }
export const keptTurns = userId => (kept.userId === userId ? kept.turns : [])

// The expense form saved a turn's expense: the chat then links to it
// instead of offering to save it a second time.
export const markAdded = (turnId, path) => {
  kept = { ...kept, turns: kept.turns.map(t => (t.id === turnId ? { ...t, added: path } : t)) }
}
