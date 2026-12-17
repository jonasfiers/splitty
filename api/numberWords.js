// Numbers as they are said, in English and Dutch ("twenty-five",
// "vijfentwintig", "achttien euro vijftig", "18 euro 50"): phone dictation
// often writes them out (2026-12-17). Pure functions. Used only to check
// that a number the model answers is really in the sentence
// (sentenceExpense.js numbersIn), so a wording that cannot be read here
// leaves the field empty; it never yields a guess.

const LANGUAGES = [
    {
        small: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen',
            'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'],
        tens: ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'],
        join: (ten, unit) => ten + unit,
        and: 'and', hundred: 'hundred', thousand: 'thousand',
    },
    {
        small: ['nul', 'een', 'twee', 'drie', 'vier', 'vijf', 'zes', 'zeven', 'acht', 'negen', 'tien', 'elf', 'twaalf', 'dertien',
            'veertien', 'vijftien', 'zestien', 'zeventien', 'achttien', 'negentien'],
        tens: ['twintig', 'dertig', 'veertig', 'vijftig', 'zestig', 'zeventig', 'tachtig', 'negentig'],
        join: (ten, unit) => `${unit}en${ten}`,
        and: 'en', hundred: 'honderd', thousand: 'duizend',
    },
];

// Every number from 0 to 9999 without "thousand", written without spaces
// ("onehundredandfive", "twaalfhonderd") → its value.
const tables = LANGUAGES.map(l => {
    const below100 = [...l.small];
    l.tens.forEach((ten, i) => {
        below100[20 + i * 10] = ten;
        for (let u = 1; u < 10; u++) below100[20 + i * 10 + u] = l.join(ten, l.small[u]);
    });
    const table = new Map(below100.map((w, n) => [w, n]));
    for (let h = 1; h < 100; h++) {
        if (h > 9 && h % 10 === 0) continue; // "twenty hundred" is not said
        for (const start of h === 1 ? [l.hundred, below100[1] + l.hundred] : [below100[h] + l.hundred]) {
            table.set(start, h * 100);
            for (let n = 1; n < 100; n++) {
                table.set(start + below100[n], h * 100 + n);
                table.set(start + l.and + below100[n], h * 100 + n);
            }
        }
    }
    return { ...l, table };
});

const AND = new Set(['and', 'en']);
const POINT = new Set(['point', 'komma', 'punt']);
const HALF = /^(.+?)(?:andahalf|eneenhalf|eneenhalve|enhalf|enhalve)$/;
const ONE_AND_HALF = new Set(['anderhalf', 'anderhalve']);
const MONEY = new Set(['€', '$', '£', '¥', 'eur', 'euro', 'euros', 'dollar', 'dollars', 'pound', 'pounds', 'pond', 'franc', 'francs', 'frank']);
const CENTS = new Set(['cent', 'cents', 'eurocent', 'centen', 'pence']);

// What may follow an amount; another word ("40 euro 12 people") may be what
// the second number counts.
const AFTER_AMOUNT = new Set([',', '.', ';', 'for', 'voor', 'with', 'met', 'on', 'aan', 'at', 'bij', 'op', 'in', 'yesterday', 'gisteren', 'today', 'vandaag']);

const isDigits = w => /^\d+$/.test(w);

// One whole number, its words written together → value, or null.
function whole(w) {
    if (isDigits(w)) return Number(w);
    for (const { table, thousand, and } of tables) {
        if (table.has(w)) return table.get(w);
        const at = w.indexOf(thousand);
        if (at < 0) continue;
        const before = w.slice(0, at);
        const after = w.slice(at + thousand.length);
        const many = !before ? 1 : isDigits(before) ? Number(before) : table.get(before);
        const rest = !after ? 0 : table.get(after) ?? (after.startsWith(and) ? table.get(after.slice(and.length)) : undefined);
        if (many > 0 && many < 1000 && rest < 1000) return many * 1000 + rest;
    }
    return null;
}

const isNumberWord = w => whole(w) != null || ONE_AND_HALF.has(w) || HALF.test(w);
const inRun = w => isNumberWord(w) || AND.has(w) || POINT.has(w) || w === 'a' || w === 'half' || w === 'halve';

// What follows "point": "five" .5, "twenty five" .25, "zero five" .05.
function fraction(tokens) {
    const each = tokens.map(whole);
    const digits = each.length && each.every(n => n != null && n < 10) ? each.join('') : String(whole(tokens.join('')) ?? '');
    return digits ? Number(`0.${digits}`) : null;
}

// The readings of number words that stand next to each other. One number
// when they make one ("one hundred twenty": 120, so not 100 or 20);
// "eighteen fifty" is 18.5 or 1850; "eight and twelve" is both.
function readRun(tokens) {
    let from = 0;
    let to = tokens.length;
    const edge = w => AND.has(w) || POINT.has(w) || w === 'a';
    while (from < to && edge(tokens[from])) from++;
    while (to > from && edge(tokens[to - 1])) to--;
    const run = tokens.slice(from, to);
    if (!run.length) return [];
    // "een" is nearly always "a"; "één" arrives here as "eén".
    if (run.length === 1 && run[0] === 'een') return [];
    const joined = run.map(w => (w === 'eén' ? 'een' : w)).join('');
    if (ONE_AND_HALF.has(joined)) return [1.5];
    const digitTokens = run.filter(isDigits).length;
    if (digitTokens < 2) {
        const n = whole(joined);
        if (n != null) return [n];
        const half = HALF.exec(joined);
        const base = half && whole(half[1]);
        if (base != null) return [base + 0.5];
    }
    const point = run.findIndex(w => POINT.has(w));
    if (point > 0) {
        const n = whole(run.slice(0, point).join(''));
        const f = fraction(run.slice(point + 1));
        return n != null && f != null ? [n + f] : [];
    }
    if (run[0] === 'een') return readRun(run.slice(1));
    for (let i = 1; i < run.length; i++) {
        if (AND.has(run[i])) continue;
        const a = whole(run.slice(0, i).join(''));
        const b = whole(run.slice(i).join(''));
        if (a != null && b >= 10 && b < 100 && digitTokens < 2) return [a + b / 100, a * 100 + b];
    }
    const and = run.findIndex(w => AND.has(w));
    return and > 0 ? [...readRun(run.slice(0, and)), ...readRun(run.slice(and + 1))] : [];
}

// Lower case, no accents, except that "één" (the number) stays apart from
// "een" (the article).
const plain = s => String(s).toLowerCase().normalize('NFC')
    .replace(/(?<!\p{L})(?:één|eén|éen)(?!\p{L})/gu, '\u0001')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/\u0001/g, 'eén');

// Every number said in the sentence in words, or in words and digits
// together ("18 euro 50", "12 duizend", "50 cent"). Plain digits are
// numbersIn's own.
function spokenNumbers(sentence) {
    const tokens = plain(sentence).replace(/(?<=\p{L})-(?=\p{L})/gu, ' ')
        .match(/\d+(?:[.,']\d+)*|\p{L}+|[^\s\p{L}\d]/gu) ?? [];
    const out = [];
    const runs = []; // { at, end, values }
    for (let i = 0; i < tokens.length;) {
        if (!inRun(tokens[i]) && tokens[i] !== 'eén') { i++; continue; }
        let end = i;
        while (end < tokens.length && (inRun(tokens[end]) || tokens[end] === 'eén')) end++;
        runs.push({ at: i, end, values: readRun(tokens.slice(i, end)) });
        i = end;
    }
    for (let k = 0; k < runs.length; k++) {
        const { end, values } = runs[k];
        // "fifty cents" is 0.5, not 50.
        if (CENTS.has(tokens[end])) { out.push(...values.map(v => v / 100)); continue; }
        // "eighteen euros (and) fifty (cents)"
        const next = runs[k + 1];
        const then = next && next.at === end + 1 && MONEY.has(tokens[end]) ? tokens[next.end] : null;
        const cents = then === null ? [] : next.values.filter(b => Number.isInteger(b) && b > 0 && b < 100 && (b >= 10 || CENTS.has(then)));
        const both = values.filter(Number.isInteger).flatMap(a => cents.map(b => a + b / 100));
        out.push(...both);
        // Surely one amount: then neither half of it counts as a number said.
        if (both.length && (then === undefined || AFTER_AMOUNT.has(then) || CENTS.has(then))) { k++; continue; }
        out.push(...values);
    }
    return out;
}

module.exports = { spokenNumbers };
