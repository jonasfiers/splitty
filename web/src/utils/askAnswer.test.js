// What "Ask Splitty" says (askAnswer.js), 2026-12-17.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { answerInWords } from './askAnswer.js'

const bram = { id: 'b', name: 'Bram Test' }
const g = (id, net, iso = 'EUR') => ({ id, title: id.toUpperCase(), iso, net })
const balance = (groups, query = { kind: 'balance', person: bram }) => answerInWords({ kind: 'balance', query, people: groups.length || query.person ? [{ ...bram, groups }] : [] })
const plain = s => s.replace(/\u00a0/g, ' ')

test('balance: who owes whom, never currencies added up', () => {
  assert.match(balance([g('x', 2500)]).text, /^Bram owes you .*25[.,]00.*\.$/)
  assert.match(balance([g('x', -2500)]).text, /^You owe Bram /)
  assert.equal(balance([]).text, 'You and Bram are settled up.')
  assert.match(balance([g('x', 2500), g('y', -2000, 'JPY')]).text, /^Bram owes you .* and you owe Bram .*2[.,]000\.$/)
  assert.equal(balance([g('x', 500), g('y', -500)]).text, 'It evens out between you and Bram, but not per group.')
  assert.equal(balance([], { kind: 'balance' }).text, 'You\'re all settled up.')
  assert.equal(balance([g('x', 2500)]).rows[0].to, '/groups/x')
})

test('spending: whose, how many, and what was looked up', () => {
  const totals = [{ iso: 'EUR', total: 4200, count: 2, categories: [{ name: 'Food', total: 4200 }] }]
  const say = (query, extra) => answerInWords({ kind: 'spending', query: { kind: 'spending', ...query }, range: null, totals, ...extra })
  assert.match(plain(say({ share_of: { me: true } }).text), /^You spent .*42[.,]00, in 2 expenses\.$/)
  assert.match(say({ paid_by: bram }).text, /^Bram paid /)
  assert.match(say({}).text, /^Together you spent /)
  assert.equal(say({}).scope, 'All groups · all time')
  assert.equal(say({ share_of: { me: true }, paid_by: bram, category: { name: 'Food' }, group: { name: 'Lisbon' } }, { range: { from: '2026-11-01', to: '2026-11-30' } }).scope,
    'Food · paid by Bram · Lisbon · 01-11-2026 to 30-11-2026')
  assert.equal(say({}, { totals: [] }).text, 'I found no expenses for that.')
})

test('find: one, some of many, all', () => {
  const e = id => ({ id, groupId: 'g', groupTitle: 'Flat', description: id, date: '2026-11-03', paidByName: 'Bram', amount: 1000, iso: 'EUR', groupIso: 'EUR', base: 1000, share: null })
  const say = (query, found, shown) => answerInWords({ kind: 'find', query: { kind: 'find', sort: 'newest', count: 5, ...query }, range: null, found, totals: [{ iso: 'EUR', total: found * 1000 }], expenses: shown })
  assert.equal(say({}, 1, [e('a')]).text, 'I found one expense:')
  assert.equal(say({ sort: 'largest', count: 1 }, 9, [e('a')]).text, 'The most expensive of 9 expenses:')
  assert.match(say({ count: 2 }, 9, [e('a'), e('b')]).text, /^The latest of 9 expenses, .* in total:$/)
  assert.match(say({}, 2, [e('a'), e('b')]).text, /^I found 2 expenses, .* in total:$/)
  assert.deepEqual([say({}, 1, [e('a')]).rows[0].to, say({}, 1, [e('a')]).rows[0].meta], ['/groups/g/expenses/a', '03-11-2026 · paid by Bram · Flat'])
})

test('an expense to add: what the form will open with', () => {
  const members = [{ id: 'me', name: 'Anna Test' }, bram]
  const say = (prefill, category = null) => answerInWords({ kind: 'add', group: { id: 'g', name: 'Flat' }, members, category, prefill: { currencyIso: 'EUR', ...prefill } }, 'me')
  const share = (userId, included, amount) => ({ userId, included, amount })
  assert.match(say({ description: 'Taxi', amount: 1850 }).text, /^Taxi, .*18[.,]50$/)
  assert.equal(say({}).text, 'New expense, no amount yet')
  assert.equal(say({}).scope, 'Flat · today · paid by you · split equally with everyone · no category yet')
  assert.equal(say({ date: '2026-12-16', paidByUserId: 'b', split: 'equal', shares: [share('me', true), share('b', true)] }, 'Taxi').scope,
    'Flat · 16-12-2026 · paid by Bram · split equally between you and Bram · Taxi')
  assert.match(say({ split: 'amounts', shares: [share('me', true, 500), share('b', true, 1000)] }).scope, /you .*5[.,]00 and Bram .*10[.,]00/)
  assert.match(say({ split: 'equal', shares: [share('me', false), share('b', true)] }).scope, /· for Bram ·/)
})
