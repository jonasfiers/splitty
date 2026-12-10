#!/usr/bin/env node
// Eval of expense from a sentence (2026-12-10): every sentence in
// sentences.json through the real prompt (api/sentenceExpense.js
// buildMessages), the real model call (api/llmService.js chatJson) and the
// real mapping (mapResult), against a fixed made-up group. Prints per case
// which expected fields came out right, and how long the model took.
// Manual, not a deploy gate: the model answers differ a little between runs.
//
//   LLM_URL=https://llm.home.jonasfiers.eu node scripts/llm-eval/run.js [case-id ...]
//
// Run it from a machine allowed to reach llm.home (CT104/CT116 once their
// firewall allows it). One case at a time, as the API does: the model is
// shared with Home Assistant's voice assistant. Exit 1 when a check fails.
const path = require('node:path');
const fs = require('node:fs');
const { buildMessages, mapResult, SCHEMA } = require('../../api/sentenceExpense');
const { chatJson, LlmError } = require('../../api/llmService');

const TODAY = '2026-12-10'; // a Thursday: the expected dates count from it
const MEMBERS = [
    { id: 'bram', name: 'Bram Test' },
    { id: 'chloe', name: 'Chloé Test' },
    { id: 'anna', name: 'Anna Test' },
];
const GROUPS = { default: MEMBERS, twoAnnas: [...MEMBERS, { id: 'anna2', name: 'Anna Peeters' }] };
// Codes only, as production's database holds them (sentenceExpense.js names them).
const CURRENCIES = ['EUR', 'USD', 'JPY', 'TWD'].map(iso => ({ iso }));
const CATEGORIES = ['Groceries', 'Restaurants', 'Drinks', 'Stay', 'Taxi', 'Fuel', 'Tickets', 'Parking']
    .map(name => ({ id: `cat-${name.toLowerCase()}`, name }));

const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'sentences.json'), 'utf8'));

// One expected field against the result: true when it matches.
function check(field, want, { prefill, filled, flags }) {
    // flags: these fields must be flagged; [] = no flags at all.
    if (field === 'flags') return want.length ? want.every(f => flags.some(x => x.field === f)) : flags.length === 0;
    if (field === 'shares') {
        if (want === null) return !filled.includes('shares');
        const included = (prefill.shares ?? []).filter(s => s.included).map(s => s.userId).sort();
        if (JSON.stringify(included) !== JSON.stringify([...want.included].sort())) return false;
        return !want.amounts || Object.entries(want.amounts).every(([id, a]) => prefill.shares.find(s => s.userId === id)?.amount === a);
    }
    if (want === null) return !filled.includes(field);
    return prefill[field] === want;
}

async function main() {
    if (!process.env.LLM_URL) { console.error('Set LLM_URL (e.g. https://llm.home.jonasfiers.eu).'); process.exit(2); }
    const only = process.argv.slice(2);
    let fields = 0, failed = 0, totalMs = 0, runs = 0;
    for (const c of cases.filter(x => !only.length || only.includes(x.id))) {
        const ctx = {
            today: TODAY, meId: c.speaker ?? 'anna', members: GROUPS[c.group ?? 'default'], groupIso: c.groupIso ?? 'EUR',
            currencies: CURRENCIES, categories: CATEGORIES, sentence: c.sentence,
        };
        const [system, user] = buildMessages(ctx);
        const started = Date.now();
        let result = null, error = null;
        try {
            result = mapResult(await chatJson({ system: system.content, user: user.content, schema: SCHEMA, timeoutMs: 60000 }), ctx);
            if (!result) error = 'unreadable';
        } catch (err) {
            error = err instanceof LlmError ? err.message : `${err.name}: ${err.message}`;
        }
        const ms = Date.now() - started;
        totalMs += ms; runs++;
        const marks = Object.entries(c.expect).map(([field, want]) => {
            fields++;
            const ok = !error && check(field, want, result);
            if (!ok) failed++;
            return `${ok ? 'ok' : 'FAIL'} ${field}`;
        });
        console.log(`${c.id.padEnd(18)} ${String(ms).padStart(6)} ms  ${error ? `ERROR ${error}` : marks.join(', ')}`);
        if (process.env.VERBOSE || (!error && marks.some(m => m.startsWith('FAIL')))) {
            console.log(`    ${JSON.stringify({ prefill: result?.prefill, flags: result?.flags?.map(f => f.message) })}`);
        }
    }
    console.log(`\n${fields - failed}/${fields} fields right, ${runs} sentences, ${runs ? Math.round(totalMs / runs) : 0} ms on average`);
    process.exit(failed ? 1 : 0);
}

main();
