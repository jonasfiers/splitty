import { formatCurrency, formatDate } from './currency.js'

// Puts an answer of POST /admin/ask ("Ask Splitty", 2026-12-17) into words:
// { text, scope, rows }, or an expense to add. The API looks it up (api/expenseLookups.js); the home
// model never sees or writes an amount.
//
// text:  the answer itself
// scope: what exactly was looked up ("Food · Lisbon · 01-11-2026 to
//        30-11-2026"), always shown: a question read wrongly is visible there
// rows:  [{ key, to?, title, meta?, amount, iso, sign? }]

const name = v => v.name.split(' ')[0]
const list = parts => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`)
const money = totals => list(totals.map(t => formatCurrency(t.total, t.iso)))

function days(range) {
  if (!range) return null
  const { from, to } = range
  if (from && from === to) return formatDate(from)
  if (from && to) return `${formatDate(from)} to ${formatDate(to)}`
  return from ? `since ${formatDate(from)}` : `up to ${formatDate(to)}`
}

function scopeOf({ query: q, range, kind }) {
  return [
    q.category?.name,
    q.text && `“${q.text}”`,
    kind === 'find' && q.share_of && `shared by ${q.share_of.me ? 'you' : name(q.share_of)}`,
    (kind === 'find' || q.share_of) && q.paid_by && `paid by ${q.paid_by.me ? 'you' : name(q.paid_by)}`,
    q.group?.name ?? 'All groups',
    kind !== 'balance' && (days(range) ?? 'all time'),
  ].filter(Boolean).join(' · ')
}

// Nets per currency, never one added to another: [{ iso, total }], + is owed to you.
function perCurrency(groups) {
  const byIso = new Map()
  for (const g of groups) byIso.set(g.iso, (byIso.get(g.iso) ?? 0) + g.net)
  return [...byIso].map(([iso, total]) => ({ iso, total }))
}

function balanceWords({ query, people }) {
  const rows = people.flatMap(p => p.groups.map(g => ({
    key: `${p.id} ${g.id}`, to: `/groups/${g.id}`, title: query.person ? g.title : p.name, meta: query.person ? null : g.title, amount: g.net, iso: g.iso, sign: true,
  })))
  const nets = perCurrency(people.flatMap(p => p.groups))
  const who = query.person && name(query.person)
  const owed = nets.filter(n => n.total > 0)
  const owe = nets.filter(n => n.total < 0).map(n => ({ ...n, total: -n.total }))
  if (!rows.length) return { text: who ? `You and ${who} are settled up.` : 'You\'re all settled up.', rows }
  const parts = [
    owed.length && (who ? `${who} owes you ${money(owed)}` : `you're owed ${money(owed)}`),
    owe.length && (who ? `you owe ${who} ${money(owe)}` : `you owe ${money(owe)}`),
  ].filter(Boolean)
  // Several groups that cancel out: settled in all, not per group.
  const text = parts.length ? list(parts) : `it evens out${who ? ` between you and ${who}` : ''}, but not per group`
  return { text: `${text[0].toUpperCase()}${text.slice(1)}${!who && parts.length ? ' in all' : ''}.`, rows }
}

const expenses = n => `${n} ${n === 1 ? 'expense' : 'expenses'}`

function spendingWords({ query: q, totals }) {
  if (!totals.length) return { text: 'I found no expenses for that.', rows: [] }
  const subject = q.share_of ? `${q.share_of.me ? 'You' : name(q.share_of)} spent`
    : q.paid_by ? `${q.paid_by.me ? 'You' : name(q.paid_by)} paid`
    : 'Together you spent'
  const count = totals.reduce((n, t) => n + t.count, 0)
  // Where it went, when that adds something.
  const rows = q.category || q.text ? [] : totals.flatMap(t => (t.categories.length > 1
    ? t.categories.map(c => ({ key: `${t.iso} ${c.name}`, title: c.name, amount: c.total, iso: t.iso })) : []))
  return { text: `${subject} ${money(totals)}, in ${expenses(count)}.${rows.length ? ' Mostly on:' : ''}`, rows }
}

const ORDER = { newest: 'The latest', oldest: 'The first', largest: 'The most expensive', smallest: 'The cheapest' }

function findWords({ query: q, found, totals, expenses: shown }) {
  if (!found) return { text: 'I found no expenses for that.', rows: [] }
  const rows = shown.map(e => ({
    key: e.id, to: `/groups/${e.groupId}/expenses/${e.id}`, title: e.description,
    meta: [formatDate(e.date), e.paidByName && `paid by ${e.paidByName}`, !q.group && e.groupTitle].filter(Boolean).join(' · '),
    // Someone's share is in the group's currency, the expense in its own.
    ...(e.share != null ? { amount: e.share, iso: e.groupIso } : { amount: e.amount, iso: e.iso }),
  }))
  if (found === 1) return { text: 'I found one expense:', rows }
  if (q.count === 1) return { text: `${ORDER[q.sort]} of ${expenses(found)}${rows.length > 1 ? ', per currency' : ''}:`, rows }
  const all = `${expenses(found)}, ${money(totals)} in total`
  return { text: rows.length < found ? `${ORDER[q.sort]} of ${all}:` : `I found ${all}:`, rows }
}

// An expense to add, as the form will open with it: what the sentence did
// not say is the form's own default (today, paid by me, everyone equally).
function addWords({ prefill: p, members, category, group }, meId) {
  const who = id => (id === meId ? 'you' : name(members.find(m => m.userId === id || m.id === id) ?? { name: 'someone' }))
  const inIt = p.shares?.filter(s => s.included) ?? []
  const split = !p.shares ? 'split equally with everyone'
    : p.split === 'amounts' ? list(inIt.map(s => `${who(s.userId)} ${formatCurrency(s.amount, p.currencyIso)}`))
    : inIt.length === 1 ? `for ${who(inIt[0].userId)}`
    : `split equally between ${list(inIt.map(s => who(s.userId)))}`
  return {
    text: [p.description || 'New expense', p.amount ? formatCurrency(p.amount, p.currencyIso) : 'no amount yet'].join(', '),
    rows: [],
    scope: [group.name, p.date ? formatDate(p.date) : 'today', `paid by ${who(p.paidByUserId ?? meId)}`, split, category ?? 'no category yet'].join(' · '),
  }
}

export function answerInWords(answer, meId) {
  if (answer.kind === 'add') return addWords(answer, meId)
  const words = { balance: balanceWords, spending: spendingWords, find: findWords }[answer.kind](answer)
  return { ...words, scope: scopeOf(answer) }
}
