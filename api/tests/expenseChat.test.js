// Ask Splitty, the mapping part (expenseChat.js, 2026-12-17): in this
// process, no API, no database, no model. What the model answers is written
// out by hand; what matters is which lookup Splitty makes of it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const c = require('../expenseChat');

const PEOPLE = [['anna', 'Anna Test'], ['bram', 'Bram Test'], ['chloe', 'Chloé Test'], ['dave1', 'David Test'], ['dave2', 'David Peeters']].map(([id, name]) => ({ id, name }));
const GROUPS = [
    { id: 'flat', name: 'Flat', memberIds: ['anna', 'bram', 'dave2'] },
    { id: 'lisbon', name: 'Lisbon 2026 🌞', memberIds: ['anna', 'bram', 'chloe', 'dave1'] },
];
const CATEGORIES = [{ id: 'food', name: 'Food', fullName: 'Food' }, { id: 'taxi', name: 'Taxi', fullName: 'Transport - Taxi' },
    { id: 'o1', name: 'Other', fullName: 'Food - Other' }, { id: 'o2', name: 'Other', fullName: 'Fun - Other' }];
const ctx = (question, previous) => {
    const x = { today: '2026-12-17', meId: 'anna', people: PEOPLE, groups: GROUPS, categories: CATEGORIES, question, previous: null };
    if (previous) x.previous = c.cleanQuery(previous, x);
    return x;
};
// Field names without the letter that sets their order.
const wire = fields => Object.fromEntries(c.SCHEMA.required.map(key => [key, fields[key.slice(2)] ?? null]));
const ask = (question, answer, previous) => {
    const x = ctx(question, previous);
    const mapped = c.mapAnswer(wire(answer), x);
    return mapped?.query ? c.resolveNames(mapped.query, x) : mapped;
};

test('names become ids: people, groups by a word of theirs, categories by their exact name', () => {
    assert.deepEqual(ask('what did Bram pay for taxis in lisbon', { kind: 'spending', paid_by: 'Bram', group: 'Lisbon', category: 'Taxi' }).query,
        { kind: 'spending', group: { id: 'lisbon', name: 'Lisbon 2026 🌞' }, paid_by: { id: 'bram', name: 'Bram Test' }, category: { id: 'taxi', name: 'Taxi' } });
    assert.deepEqual(ask('what did I spend', { kind: 'spending', share_of: 'me' }).query, { kind: 'spending', share_of: { me: true } });
    assert.deepEqual(ask('what did we spend', { kind: 'spending', share_of: 'we' }).query, { kind: 'spending' });
});

test('an unclear or unknown name is asked about, never picked; also when the model completed it', () => {
    const two = ask('how much does David owe me', { kind: 'balance', person: 'David Test' });
    assert.equal(two.ask.field, 'person');
    assert.deepEqual(two.ask.options.map(o => o.id), ['dave1', 'dave2']);
    assert.equal(ask('what does David owe me for the flat', { kind: 'balance', person: 'David', group: 'Flat' }).query.person.id, 'dave2', 'only one of them is in the flat');
    assert.match(ask('do I owe Kevin', { kind: 'balance', person: 'Kevin' }).ask.message, /Nobody .* Kevin/);
    assert.match(ask('what did Rome cost', { kind: 'spending', group: 'Rome' }).ask.message, /no group called Rome/);
    assert.equal(ask('how much does he owe me', { kind: 'balance', person: 'Bram' }).ask.message, 'Who do you mean?', 'a name the question does not hold');
    assert.deepEqual(ask('spent on other things', { kind: 'spending', category: 'Other' }).ask.options.map(o => o.label), ['Food - Other', 'Fun - Other']);
});

test('what two others owe each other is not the speaker\'s balance', () => {
    assert.equal(ask('Does Chloé owe Bram anything?', { kind: 'balance', person: 'Bram' }).query.kind, 'other');
    assert.equal(ask('Do I owe Chloé or Bram more?', { kind: 'balance', person: 'Bram' }).query.kind, 'balance');
});

test('a word to search for must be in the question; it beats a category the model thought of', () => {
    assert.deepEqual(ask('how much on pizza', { kind: 'spending', text: 'pizza', category: 'Food' }).query, { kind: 'spending', text: 'pizza' });
    assert.deepEqual(ask('how much on food', { kind: 'spending', text: 'sushi', category: 'Food' }).query, { kind: 'spending', category: { id: 'food', name: 'Food' } });
    assert.deepEqual(ask('taxi costs', { kind: 'spending', text: 'taxi' }).query, { kind: 'spending', category: { id: 'taxi', name: 'Taxi' } }, 'a category given as the word');
    assert.deepEqual(ask('how much on museums', { kind: 'spending', category: 'museums' }).query, { kind: 'spending', text: 'museums' }, 'a category that is not one');
});

test('periods, as dates', () => {
    const range = (question, period) => { const r = ask(question, { kind: 'spending', period }); return r.query ? c.rangeOf(r.query, '2026-12-17') : r; };
    const is = (r, from, to) => assert.deepEqual(r, { ...(from && { from }), ...(to && { to }) });
    is(range('this week', 'this_week'), '2026-12-14', '2026-12-20');
    is(range('last week', 'last_week'), '2026-12-07', '2026-12-13');
    is(range('last weekend', 'last_weekend'), '2026-12-12', '2026-12-13');
    is(range('last month', 'last_month'), '2026-11-01', '2026-11-30');
    is(range('last year', 'last_year'), '2025-01-01', '2025-12-31');
    is(range('on Friday', 'last friday'), '2026-12-11', '2026-12-11');
    is(range('on Thursday', 'thursday'), '2026-12-10', '2026-12-10'); // today is one: the one before
    is(range('since the first', 'from 2026-12-01'), '2026-12-01', undefined);
    is(range('those days', '2026-05-03 to 2026-05-08'), '2026-05-03', '2026-05-08');
    assert.equal(range('always', null), null);
});

test('months and day counts are read from the question, whatever the model says', () => {
    const period = (question, said = null) => { const { query, problem } = ask(question, { kind: 'spending', period: said }); if (problem) return problem; const { kind, ...rest } = query; return rest; };
    assert.deepEqual(period('total for September', 'last_month'), { period: 'month', month: 9 });
    assert.deepEqual(period('in augustus 2025', 'last_year'), { period: 'month', month: 8, year: 2025 });
    assert.deepEqual(period('the last 30 days', '10 days'), { period: 'last_days', days: 30 });
    assert.deepEqual(period('afgelopen 2 weken', null), { period: 'last_days', days: 14 });
    assert.deepEqual(period('the last thirty days', null), { period: 'last_days', days: 30 });
    assert.deepEqual(period('in may', null), { period: 'month', month: 5 });
    assert.deepEqual(period('may I ask what we spent', null), {});
    assert.deepEqual(period('since 1 October', 'from 2026-10-01'), { period: 'dates', from: '2026-10-01' }, 'a date in a month is not the month');
    assert.deepEqual(period('between March and May', '2026-03-01 to 2026-05-31'), { period: 'dates', from: '2026-03-01', to: '2026-05-31' });
});

test('a period it cannot use is said, never ignored (the answer would be for all time)', () => {
    for (const p of ['soon', 'month 13', '2026-13-01 to 2026-13-09', '2026-05-08 to 2026-05-03', '0 days']) {
        assert.match(ask('what did we spend then', { kind: 'spending', period: p }).problem, /which period/, p);
    }
});

test('a follow-up keeps what was matched; someone new is matched again', () => {
    const before = { kind: 'spending', group: { id: 'lisbon' }, share_of: { id: 'dave2' }, period: 'last_month' };
    const r = ask('and in October?', { kind: 'spending', group: 'Lisbon 2026 🌞', share_of: 'David Peeters', period: 'last_month' }, before);
    assert.deepEqual(r.query, { kind: 'spending', group: { id: 'lisbon', name: 'Lisbon 2026 🌞' }, share_of: { id: 'dave2', name: 'David Peeters' }, period: 'month', month: 10 });
    assert.equal(ask('and Chloé?', { kind: 'balance', person: 'Chloé' }, { kind: 'balance', person: { id: 'bram' } }).query.person.id, 'chloe');
    const prompt = c.buildMessages(ctx('and in October?', before))[1].content;
    assert.match(prompt, /Previous: .*David Peeters/);
    assert.ok(!/dave2|"lisbon"/.test(prompt), 'no ids in the prompt');
});

test('a query sent back by the app: only known fields and the user\'s own ids', () => {
    const x = ctx('x');
    assert.deepEqual(c.cleanQuery({ kind: 'find', group: { id: 'someone-elses' }, paid_by: { id: 'bram', name: 'hacked' }, sort: 'x', count: 9999, evil: 1, period: 'month', month: 77 }, x),
        { kind: 'find', paid_by: { id: 'bram', name: 'Bram Test' }, sort: 'newest', count: 5 });
    for (const bad of [null, 'x', {}, { kind: 'delete' }]) assert.equal(c.cleanQuery(bad, x), null);
    const q = c.cleanQuery({ kind: 'balance', person: { said: 'David' } }, x);
    assert.deepEqual(c.pick(q, { field: 'person', id: 'dave1' }, x), { kind: 'balance', person: { id: 'dave1', name: 'David Test' } });
    assert.equal(c.pick(q, { field: 'person', id: 'nobody' }, x), null);
    assert.equal(c.pick(q, { field: 'kind', id: 'dave1' }, x), null);
});

test('an expense to add: the group named, the one it was opened from, the only one that fits, or asked', () => {
    const add = (q, group, groupId) => { const x = { ...ctx(q), groupId }; const r = c.resolveNames(c.mapAnswer(wire({ kind: 'add', group }), x).query, x); return r.ask ? r.ask.options.map(o => o.id) : r.query.group.id; };
    assert.equal(add('12 for a taxi in lisbon', 'Lisbon 2026 🌞', 'flat'), 'lisbon', 'named beats opened from');
    assert.equal(add('12 for a taxi', null, 'flat'), 'flat');
    assert.equal(add('12 for a taxi with Chloé', null), 'lisbon', 'only she is there');
    assert.deepEqual(add('12 for a taxi with Bram', null), ['flat', 'lisbon']);
    assert.deepEqual(add('12 for a taxi with David', null), ['flat', 'lisbon'], 'a different David in each');
    assert.deepEqual(add('12 for a taxi', 'Lisbon 2026 🌞'), ['lisbon', 'flat'], 'not said: offered first, not taken');
    assert.deepEqual(add('12 for a taxi', null, 'someone-elses'), ['flat', 'lisbon']);
    const sent = c.cleanQuery({ kind: 'add', sentence: 'x paid 5', group: { id: 'flat' }, evil: 1 }, ctx('x'));
    assert.deepEqual(sent, { kind: 'add', sentence: 'x paid 5' });
    assert.equal(c.pick(sent, { field: 'category', id: 'food' }, ctx('x')), null);
    assert.equal(c.cleanQuery({ kind: 'add', sentence: 'x'.repeat(301) }, ctx('x')), null);
});

test('no answer at all is null', () => {
    for (const bad of [null, [], 'x', {}, { a_kind: 'drop tables' }]) assert.equal(c.mapAnswer(bad, ctx('x')), null);
});
