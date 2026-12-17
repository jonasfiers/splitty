#!/usr/bin/env node
// Eval of "Ask Splitty" (2026-12-17): every question in questions.json through
// the real prompt, the real model call and the real mapping
// (api/expenseChat.js), against made-up groups. A question counts as right
// only when the whole lookup is: right names, right period, nothing extra.
// Wrong ones are split in "refused" (it asked or gave up: harmless) and
// "WRONG" (it would have answered something else). Manual, like run.js.
//
//   LLM_URL=https://llm.example.org node scripts/llm-eval/run-chat.js [--fresh | --fresh2 | --add] [case-id ...]
//
// --fresh, --fresh2: held-out sets, written before their first run and not used to tune the prompt
//
// Exit 1 below 90% right.
const path = require('node:path');
const fs = require('node:fs');
const chat = require('../../api/expenseChat');
const { chatJson } = require('../../api/llmService');

const PEOPLE = [['anna', 'Anna Test'], ['bram', 'Bram Test'], ['chloe', 'Chloé Test'], ['david1', 'David Test'], ['david2', 'David Peeters']].map(([id, name]) => ({ id, name }));
const GROUPS = [
    { id: 'flat', name: 'Flat', memberIds: ['anna', 'bram', 'chloe'] },
    { id: 'lisbon', name: 'Lisbon 2026 🌞', memberIds: ['anna', 'bram', 'chloe', 'david1'] },
    { id: 'ski', name: 'Ski weekend', memberIds: ['anna', 'david1', 'david2'] },
];
const CATEGORIES = [['Food'], ['Groceries', 'Food'], ['Restaurants', 'Food'], ['Drinks', 'Food'], ['Transport'], ['Taxi', 'Transport'], ['Fuel', 'Transport'], ['Parking', 'Transport'],
    ['Travel'], ['Stay', 'Travel'], ['Flights', 'Travel'], ['Fun'], ['Tickets', 'Fun'], ['Home'], ['Furniture', 'Home'], ['Utilities', 'Home'], ['Gifts']]
    .map(([name, parent]) => ({ id: name.toLowerCase(), name, fullName: parent ? `${parent} - ${name}` : name, parentId: parent?.toLowerCase() ?? null }));
const base = { today: '2026-12-17', meId: 'anna', groups: GROUPS, people: PEOPLE, categories: CATEGORIES };
const NAMES = ['group', 'person', 'share_of', 'paid_by', 'category'];

const FILE = process.argv.includes('--add') ? 'questions-add.json' : process.argv.includes('--fresh2') ? 'questions-fresh2.json' : process.argv.includes('--fresh') ? 'questions-fresh.json' : 'questions.json';
const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, FILE), 'utf8'));
const asSent = q => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, NAMES.includes(k) ? (v === 'me' ? { me: true } : { id: v }) : v]));
const flat = q => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, NAMES.includes(k) ? (v.me ? 'me' : v.id ?? `?${v.said}`) : v]));
const key = (q, loose = []) => JSON.stringify(Object.entries(q).filter(([k]) => !loose.includes(k)).sort(([a], [b]) => a.localeCompare(b)));

async function main() {
    if (!process.env.LLM_URL) { console.error('Set LLM_URL (e.g. https://llm.example.org).'); process.exit(2); }
    const only = process.argv.slice(2).filter(a => !a.startsWith('--'));
    let right = 0, refused = 0, runs = 0, ms = 0;
    for (const c of cases.filter(x => !only.length || only.includes(x.id))) {
        const ctx = { ...base, question: c.q };
        ctx.previous = c.previous ? chat.cleanQuery(asSent(c.previous), ctx) : null;
        const [system, user] = chat.buildMessages(ctx);
        const started = Date.now();
        let raw = null, got, ask = null;
        try {
            raw = await chatJson({ system: system.content, user: user.content, schema: chat.SCHEMA, timeoutMs: 90000 });
            const mapped = chat.mapAnswer(raw, ctx);
            if (!mapped || mapped.problem) got = { kind: 'problem' };
            else { const r = chat.resolveNames(mapped.query, ctx); got = flat(r.query); delete got.sentence; ask = r.ask?.field ?? null; }
        } catch (err) { got = { kind: `error ${err.message}` }; }
        const took = Date.now() - started;
        ms += took; runs++;
        const ok = c.not ? got.kind !== c.not : c.kind || (c.expect?.kind === 'add' && !c.expect.group) ? got.kind === (c.kind ?? 'add') : c.ask ? ask === c.ask : !ask && key(got, c.loose) === key(c.expect, c.loose);
        const soft = !ok && (ask || ['problem', 'other'].includes(got.kind) || got.kind.startsWith('error'));
        if (ok) right++; else if (soft) refused++;
        console.log(`${ok ? 'ok     ' : soft ? 'refused' : 'WRONG  '} ${c.id.padEnd(18)} ${String(took).padStart(6)} ms${ok ? '' : `  ${c.q}\n          want ${c.ask ? `to ask for ${c.ask}` : JSON.stringify(c.expect ?? c.kind ?? `not ${c.not}`)}\n          got  ${JSON.stringify(got)}${ask ? ` asks ${ask}` : ''}\n          raw  ${JSON.stringify(raw)}`}`);
    }
    const pct = runs ? (100 * right) / runs : 0;
    console.log(`\n${right}/${runs} right (${pct.toFixed(0)}%), ${refused} refused, ${runs - right - refused} wrong; ${runs ? Math.round(ms / runs) : 0} ms on average`);
    process.exit(pct < 90 ? 1 : 0);
}

main();
