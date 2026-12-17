// Numbers said in words (numberWords.js, 2026-12-17): phone dictation writes
// "achttien euro vijftig" for 18,50. No API, no database, no model.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spokenNumbers } = require('../numberWords');
const s = require('../sentenceExpense');

const reads = cases => {
    for (const [text, want] of cases) {
        assert.deepEqual([...new Set(spokenNumbers(text))].sort((a, b) => a - b), want, text);
    }
};

test('whole numbers, English and Dutch, written together or apart', () => reads([
    ['I paid forty-two for dinner', [42]],
    ['twenty five euros', [25]],
    ['a hundred euros', [100]],
    ['one hundred and twenty three', [123]],
    ['two thousand five hundred', [2500]],
    ['Ik betaalde vijfentwintig euro', [25]],
    ['tweeëntwintig', [22]],
    ['twee honderd vijftig', [250]],
    ['twaalfhonderd euro', [1200]],
    ['twaalfduizend vijfhonderd yen', [12500]],
    ['12 duizend yen', [12000]],
]));

test('amounts with cents', () => reads([
    ['achttien euro vijftig', [18.5]],
    ['18 euro 50 voor de taxi', [18.5]],
    ['18 euro vijftig', [18.5]],
    ['eighteen euros and fifty cents', [18.5]],
    ['zesendertig euro vijf cent', [36.05]],
    ['eighteen point five', [18.5]],
    ['twelve point zero five', [12.05]],
    ['achttien komma vijf', [18.5]],
    ['vijftig cent', [0.5]],
    ['eighteen fifty', [18.5, 1850]], // unclear, so both
]));

test('halves, the article "een", and two numbers side by side', () => reads([
    ['anderhalve nacht', [1.5]],
    ['twee en een half', [2.5]],
    ['tweeënhalve nacht', [2.5]],
    ['één nacht', [1]],
    ['een taxi van dertig euro', [30]],
    ['Twaalf voor Anna en acht voor mij', [8, 12]],
    ['twelve and eight', [8, 12]],
    ['40 euro 12 people', [12, 40, 40.12]],
    ['dinner with Anna and Bram', []],
]));

test('a spoken amount fills the form; one the model got wrong does not', () => {
    const ctx = {
        today: '2026-12-17', meId: 'anna', members: [{ id: 'anna', name: 'Anna Test' }, { id: 'bram', name: 'Bram Test' }],
        groupIso: 'EUR', currencies: [{ iso: 'EUR' }], categories: [], sentence: 'Ik betaalde achttien euro vijftig voor de taxi',
    };
    const answer = amount => s.mapResult({ description: 'Taxi', amount, currency: 'euro', payer: 'me' }, ctx);
    assert.equal(answer(18.5).prefill.amount, 1850);
    assert.deepEqual(answer(18.5).flags, []);
    for (const wrong of [18, 50, 80.5, 1850]) {
        assert.equal(answer(wrong).prefill.amount, undefined, `${wrong}`);
        assert.equal(answer(wrong).flags[0].field, 'amount');
    }
});
