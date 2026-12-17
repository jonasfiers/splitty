// Ask Splitty through the API (2026-12-17): POST /admin/ask against a made-up
// Ollama (fakeOllama.js). The amounts are Splitty's own and agree with the
// rest of the app; another user's groups never show up, whatever is asked or
// sent; and no amount, description or id reaches the model or the log.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, stopApi, restartApi, createUser, createGroup, addExpense, balances, run, apiLog, DATES } = require('./helpers');
const { startFakeOllama } = require('./fakeOllama');
const { SCHEMA } = require('../expenseChat');

const wire = fields => Object.fromEntries(SCHEMA.required.map(key => [key, fields[key.slice(2)] ?? null]));
const makeAdmin = u => run('MATCH (u:User {id: $id}) SET u.role = "admin"', { id: u.id });
let fake, anna, bram, chloe, olga, flat, lisbon, yenTrip, secretGroup;
const ask = (user, question, answer, extra = {}) => { fake.reply = { answer: wire(answer) }; return user.api.post('/admin/ask', { question, ...extra }); };

before(async () => {
    fake = await startFakeOllama();
    await setup();
    [anna, bram, chloe, olga] = [await createUser('Anna'), await createUser('Bram'), await createUser('Chloé'), await createUser('Olga')];
    await makeAdmin(anna); await makeAdmin(olga);
    flat = await createGroup([anna, bram], { title: 'Flat' });
    lisbon = await createGroup([anna, bram, chloe], { title: 'Lisbon' });
    yenTrip = await createGroup([anna, bram], { title: 'Tokyo', currencyIso: 'JPY' });
    secretGroup = await createGroup([olga, bram], { title: 'Olga secret' });
    const ok = async p => { const r = await p; assert.equal(r.status, 201, JSON.stringify(r.body)); };
    await ok(addExpense(anna, flat, { amount: 5000, payer: anna, shares: { [bram.id]: 2500 }, description: 'Zanzibar groceries', date: DATES.d1 }));
    await ok(addExpense(anna, lisbon, { amount: 9000, payer: bram, shares: { [anna.id]: 3000, [chloe.id]: 3000 }, description: 'Dinner', date: DATES.d1 }));
    await ok(addExpense(anna, lisbon, { amount: 3000, payer: anna, shares: { [chloe.id]: 1000, [bram.id]: 1000 }, description: 'Pizza night', date: DATES.d2 }));
    await ok(addExpense(anna, lisbon, { amount: 10000, payer: anna, shares: { [bram.id]: 5000 }, currencyIso: 'TWD', description: 'Train', categoryId: 'cat-travel', date: DATES.d2 }));
    await ok(addExpense(anna, yenTrip, { amount: 4000, payer: bram, shares: { [anna.id]: 2000 }, currencyIso: 'JPY', description: 'Ramen', date: DATES.d2 }));
    await ok(addExpense(olga, secretGroup, { amount: 7777, payer: bram, shares: { [olga.id]: 3000 }, description: 'Hidden present' }));
});
after(async () => { await stopApi(); await fake?.close(); });

test('off without LLM_URL, admins only with it', async () => {
    assert.equal((await ask(anna, 'what do I owe', { kind: 'balance' })).status, 404);
    await restartApi({ LLM_URL: fake.url, LLM_TIMEOUT_MS: '1500' });
    assert.equal((await ask(bram, 'what do I owe', { kind: 'balance' })).status, 403);
    assert.equal((await anna.api.post('/admin/ask', { question: 'x' })).status, 400);
    assert.equal(fake.requests.length, 0);
});

test('balance: per group, the same as the group page', async () => {
    const r = await ask(anna, 'How much does Bram owe me?', { kind: 'balance', person: 'Bram' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const groups = Object.fromEntries(r.body.people[0].groups.map(g => [g.id, g.net]));
    assert.equal(groups[flat], 2500);
    assert.equal(groups[flat], (await balances(anna, flat))[anna.id]);
    assert.equal(groups[yenTrip], -2000);
    assert.ok(!JSON.stringify(r.body).includes('Olga'), 'Bram\'s group with Olga is not Anna\'s');
    const all = await ask(anna, 'who owes me in the flat', { kind: 'balance', group: 'Flat' });
    assert.deepEqual(all.body.people.map(p => [p.id, p.groups.length]), [[bram.id, 1]]);
});

test('spending: everyone\'s, one person\'s share, what someone paid; per group currency', async () => {
    const total = async (q, a) => Object.fromEntries((await ask(anna, q, { kind: 'spending', ...a })).body.totals.map(t => [t.iso, t.total]));
    // The Taiwanese train: 100.00 TWD = 2.80 EUR.
    assert.deepEqual(await total('what did we spend', {}), { EUR: 5000 + 9000 + 3000 + 280, JPY: 4000 });
    assert.deepEqual(await total('what did I spend', { share_of: 'me' }), { EUR: 2500 + 3000 + 1000 + 140, JPY: 2000 });
    assert.deepEqual(await total('what did Chloé spend', { share_of: 'Chloé' }), { EUR: 4000 });
    assert.deepEqual(await total('what did Bram pay', { paid_by: 'Bram' }), { EUR: 9000, JPY: 4000 });
    assert.deepEqual(await total('food in Lisbon', { group: 'Lisbon', category: 'Food' }), { EUR: 12000 }, 'a parent category counts its children');
    assert.deepEqual(await total('on pizza', { text: 'pizza' }), { EUR: 3000 });
    assert.deepEqual(await total('in Lisbon on one day', { group: 'Lisbon', period: `${DATES.d1} to ${DATES.d1}` }), { EUR: 9000 });
    assert.deepEqual(await total('on pizza last year', { text: 'pizza', period: 'last_year' }), {});
});

test('find: sorted, counted, largest per currency; settlements left out', async () => {
    const settle = await bram.api.post('/settlements', { groupId: flat, amount: 500, currencyIso: 'EUR', date: DATES.d2, paidByUserId: bram.id, receivedByUserId: anna.id });
    assert.ok(settle.status < 300, JSON.stringify(settle.body));
    const big = await ask(anna, 'most expensive one', { kind: 'find', sort: 'largest', count: 1 });
    assert.deepEqual(big.body.expenses.map(e => e.description).sort(), ['Dinner', 'Ramen']);
    assert.equal(big.body.found, 5);
    const last = await ask(anna, 'last one in Lisbon', { kind: 'find', group: 'Lisbon', sort: 'newest', count: 2 });
    assert.equal(last.body.expenses.length, 2);
    assert.ok(last.body.expenses.every(e => e.date === DATES.d2 && e.groupId === lisbon));
    const first = await ask(anna, 'our first expense in Lisbon', { kind: 'find', group: 'Lisbon', sort: 'oldest', count: 1 });
    assert.equal(first.body.expenses[0].description, 'Dinner');
});

test('another user\'s group: not by name, not by id, not by a word in it', async () => {
    const byName = await ask(anna, 'what did Olga secret cost', { kind: 'spending', group: 'Olga secret' });
    assert.equal(byName.body.kind, 'ask');
    assert.ok(!JSON.stringify(byName.body.options).includes(secretGroup));
    const byWord = await ask(anna, 'find the present', { kind: 'find', text: 'present' });
    assert.equal(byWord.body.found, 0);
    const sent = await ask(anna, 'and that one?', { kind: 'spending' }, { previous: { kind: 'spending', group: { id: secretGroup, name: 'Olga secret' } } });
    assert.ok(!JSON.stringify(sent.body).includes('secret'));
    assert.ok(!fake.requests.at(-1).body.messages[1].content.includes('secret'));
    const n = fake.requests.length;
    const picked = await anna.api.post('/admin/ask', { previous: { kind: 'spending' }, pick: { field: 'group', id: secretGroup } });
    assert.equal(picked.status, 400);
    assert.equal(fake.requests.length, n);
});

test('a "which one?" answered by picking: no second model call', async () => {
    await restartApi(); // a fresh minute for the question limit
    const second = await createUser('Bram');
    await createGroup([anna, second], { title: 'Chess' });
    const r = await ask(anna, 'what does Bram owe me', { kind: 'balance', person: 'Bram' });
    assert.equal((await ask(anna, 'and on pizza?', { kind: 'find', text: 'pizza' })).body.expenses[0].description, 'Pizza night');
    assert.equal(r.body.kind, 'ask');
    assert.deepEqual(r.body.options.map(o => o.id).sort(), [bram.id, second.id].sort());
    const n = fake.requests.length;
    const picked = await anna.api.post('/admin/ask', { previous: r.body.query, pick: { field: 'person', id: second.id } });
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    assert.deepEqual(picked.body.people, [{ id: second.id, name: 'Bram', groups: [] }]);
    assert.equal(fake.requests.length, n);
});

test('adding and the rest are only named; garbage and a model that is down too', async () => {
    assert.deepEqual((await ask(anna, 'add 5 euro', { kind: 'add' })).body, { kind: 'add' });
    assert.deepEqual((await ask(anna, 'delete everything', { kind: 'other' })).body, { kind: 'other' });
    fake.reply = { content: 'Sure!' };
    assert.equal((await olga.api.post('/admin/ask', { question: 'what now' })).status, 422);
    fake.reply = { status: 502 };
    const down = await olga.api.post('/admin/ask', { question: 'what now' });
    assert.equal(down.status, 503);
    assert.match(down.body.message, /isn't available/);
});

test('the prompt holds names only, the log neither the question nor the answer', async () => {
    const all = fake.requests.map(r => JSON.stringify(r.body.messages)).join('\n');
    for (const s of [anna.id, bram.id, flat, anna.email, 'Zanzibar', 'Pizza night', '5000']) assert.ok(!all.includes(s), `${s} went to the model`);
    const { body } = fake.requests[0];
    assert.equal(body.model, 'qwen3-ha');
    assert.ok(!('num_ctx' in body.options));
    const log = apiLog();
    assert.match(log, /\[ask\] user=\S+ ms=\d+ outcome=ok/);
    assert.match(log, /outcome=unclear/);
    for (const s of ['Pizza', 'Zanzibar', 'Lisbon']) assert.ok(!log.includes(s), `${s} in the log`);
});

test('15 questions a minute', async () => {
    const dana = await createUser('Dana');
    await makeAdmin(dana);
    for (let i = 0; i < 15; i++) assert.equal((await ask(dana, 'who owes me', { kind: 'balance' })).status, 200, `call ${i + 1}`);
    assert.equal((await ask(dana, 'who owes me', { kind: 'balance' })).status, 429);
});
