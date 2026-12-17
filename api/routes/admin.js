const router = require('express').Router();
const { userServiceNeo4j, groupServiceNeo4j, categoryServiceNeo4j, currencyServiceNeo4j } = require('../crudService');
const requireAdmin = require('../middleware/requireAdmin');
const { askLimiter } = require('../middleware/rateLimiter');
const { chatJson, LlmError } = require('../llmService');
const sentenceExpense = require('../sentenceExpense');
const expenseChat = require('../expenseChat');
const lookups = require('../expenseLookups');

// Mounted behind the auth middleware. Admin-only routes use middleware/requireAdmin.

// Whether the signed-in user is an admin. Open to every signed-in user: the
// app uses it only to decide what to show; the server enforces the role on
// each admin route itself.
router.get('/me', async (req, res) => {
    try {
        const role = await userServiceNeo4j.getRole(req.user.id);
        const isAdmin = role === 'admin';
        res.json({ isAdmin, askSplitty: isAdmin && askOn() });
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Failed to read role' });
    }
});

// ADMINS — who has the admin role, granting and revoking it. Admins only.
// The role is read from the database on every admin request, so a change
// works at once, also for someone who is signed in.
router.get('/admins', requireAdmin, async (req, res) => {
    try {
        const admins = await userServiceNeo4j.listAdmins();
        res.json({ admins: admins.map(a => ({ ...a, you: a.id === req.user.id })) });
    } catch (error) {
        console.error('[admin] list admins:', error);
        res.status(500).json({ error: 'Failed to load admins' });
    }
});

router.post('/admins', requireAdmin, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email) return res.status(400).json({ error: 'Enter the email address of their account.' });
    try {
        const result = await userServiceNeo4j.grantAdmin(email);
        if (result.error === 'not_found') return res.status(404).json({ error: 'No account uses that email address.' });
        if (result.error === 'unverified') return res.status(409).json({ error: 'That account has not verified its email address yet.' });
        if (result.error === 'already') return res.status(409).json({ error: `${result.user.name} is already an admin.` });
        console.log(`[admin] ${req.user.id} granted admin to ${result.user.id}`);
        res.status(201).json({ success: true, admin: { id: result.user.id, name: result.user.name, email, you: false } });
    } catch (error) {
        console.error('[admin] grant:', error);
        res.status(500).json({ error: 'Failed to grant the admin role' });
    }
});

router.delete('/admins/:id', requireAdmin, async (req, res) => {
    try {
        const result = await userServiceNeo4j.revokeAdmin(req.params.id);
        if (result.error === 'not_admin') return res.status(404).json({ error: 'That user is not an admin.' });
        if (result.error === 'last_admin') return res.status(409).json({ error: 'Splitty needs at least one admin.' });
        console.log(`[admin] ${req.user.id} revoked admin from ${req.params.id}`);
        res.json({ success: true });
    } catch (error) {
        console.error('[admin] revoke:', error);
        res.status(500).json({ error: 'Failed to revoke the admin role' });
    }
});

// ASK SPLITTY (2026-12-17): questions about the user's own expenses, and
// adding one by typing it. Admins only, only while LLM_URL is set.
// A question: the model says which lookup it is (expenseChat.js),
// expenseLookups.js runs it as this user and the app puts the answer into
// words; no amount and no description goes to the model.
// An expense: once its group is known the model reads the sentence
// (sentenceExpense.js) and the app shows what it made of it. The user checks
// it in the expense form and saves there: nothing is saved here.
//   { question, today, previous?, groupId? }  after `previous` (the query of
//                                   the answer before it); groupId: where an
//                                   expense goes when no group is named
//   { previous, pick: {field, id}, today }  an option of a "which one?" picked
// → { kind: 'balance' | 'spending' | 'find', query, range, … },
//   { kind: 'add', query, group, members, category, prefill, filled, flags },
//   { kind: 'ask', query, field, message, options, flags? } or { kind: 'other' }.
const askOn = () => Boolean(process.env.LLM_URL);
const ASK_ERRORS = {
    unavailable: [503, 'The assistant isn\'t available right now. Try again later.'],
    timeout: [504, 'The assistant took too long. Try again.'],
    busy: [429, 'The assistant is busy, try again in a moment.'],
    unreadable: [422, 'I didn\'t understand that. Try asking it differently.'],
};

async function askContext(req, res, next) {
    const { previous, pick } = req.body ?? {};
    let question = null;
    if (!pick) {
        const cleaned = sentenceExpense.cleanSentence(req.body?.question);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error.replace('a sentence', 'a question or an expense') });
        question = cleaned.sentence;
    }
    try {
        const [{ groups }, { categories }] = await Promise.all([groupServiceNeo4j.getAllGroups(req.user.id), categoryServiceNeo4j.getAllCategories()]);
        const people = new Map(groups.flatMap(g => g.members).map(m => [m.id, { id: m.id, name: m.name }]));
        const ctx = {
            today: sentenceExpense.pickToday(req.body?.today),
            meId: req.user.id,
            groups: groups.map(g => ({ id: g.id, name: g.title, memberIds: g.members.map(m => m.id) })),
            people: [...people.values()],
            categories: categories.map(c => ({ id: c.id, name: c.name, fullName: c.full_name, parentId: c.parentId })),
            question,
            groupId: req.body?.groupId,
        };
        ctx.previous = expenseChat.cleanQuery(previous, ctx);
        // An expense is no lookup to follow up on: only its group can be picked.
        if (!pick && ctx.previous?.kind === 'add') ctx.previous = null;
        if (pick) {
            const query = expenseChat.pick(ctx.previous, pick, ctx);
            if (!query) return res.status(400).json({ error: 'That choice is no longer there. Ask again.' });
            res.locals.query = query;
        }
        res.locals.ctx = ctx;
        next();
    } catch (err) {
        console.error('[ask] context:', err.message);
        res.status(500).json({ error: 'Failed to answer' });
    }
}

const askModel = (messages, schema) => chatJson({
    system: messages[0].content, user: messages[1].content, schema, timeoutMs: Number(process.env.LLM_TIMEOUT_MS) || undefined,
});

// An expense to add, its group known → what the expense form starts from.
async function draft(query, askCtx) {
    const [group, { categories }, { currencies }] = await Promise.all([
        groupServiceNeo4j.getGroupById(query.group.id, askCtx.meId),
        categoryServiceNeo4j.getAllCategories(query.group.id),
        currencyServiceNeo4j.getAllCurrencies(),
    ]);
    if (!group.success) throw new Error('group not found');
    const g = group.groups[0];
    const members = g.members.map(m => ({ id: m.id, name: m.name }));
    const ctx = {
        today: askCtx.today,
        meId: askCtx.meId,
        members,
        groupIso: g.iso,
        // Codes only: sentenceExpense.js names them (symbol, English name) with Intl.
        currencies: currencies.map(c => ({ iso: c.iso })),
        // Expenses go in a leaf category: no parents in the list.
        categories: categories.filter(c => !categories.some(x => x.parentId === c.id)).map(c => ({ id: c.id, name: c.name })),
        sentence: query.sentence,
    };
    const result = sentenceExpense.mapResult(await askModel(sentenceExpense.buildMessages(ctx), sentenceExpense.SCHEMA), ctx);
    if (!result) throw new LlmError('unreadable');
    if (!result.filled.length) return { kind: 'ask', message: 'I couldn\'t make an expense of that. Try for example “I paid 42 for dinner with Bram yesterday”.', options: [], flags: result.flags };
    const category = ctx.categories.find(c => c.id === result.prefill.categoryId)?.name ?? null;
    return { kind: 'add', query, group: query.group, members, category, ...result };
}

// A query with every name matched → the answer.
async function answer(query, ctx) {
    if (query.kind === 'add') return draft(query, ctx);
    const person = v => (v?.me ? ctx.meId : v?.id);
    const groupId = query.group?.id;
    if (query.kind === 'balance') return { kind: 'balance', query, people: await lookups.balance(ctx.meId, { personId: query.person?.id, groupId }) };
    const range = expenseChat.rangeOf(query, ctx.today);
    const filters = { groupId, categoryId: query.category?.id, text: query.text, paidBy: person(query.paid_by), shareOf: person(query.share_of), ...range };
    if (query.kind === 'spending') return { kind: 'spending', query, range, totals: await lookups.spending(ctx.meId, filters) };
    return { kind: 'find', query, range, ...await lookups.find(ctx.meId, { ...filters, sort: query.sort, count: query.count }) };
}

router.post('/ask', requireAdmin,
    (req, res, next) => (askOn() ? next() : res.status(404).json({ error: 'Not available' })),
    askContext,
    // Picking a name of a lookup needs no model; a picked group for an expense does.
    (req, res, next) => (res.locals.query && res.locals.query.kind !== 'add' ? next() : askLimiter(req, res, next)),
    async (req, res) => {
        const { ctx } = res.locals;
        const started = Date.now();
        let outcome = 'ok';
        try {
            let { query } = res.locals;
            if (!query) {
                const mapped = expenseChat.mapAnswer(await askModel(expenseChat.buildMessages(ctx), expenseChat.SCHEMA), ctx);
                if (!mapped) throw new LlmError('unreadable');
                if (mapped.problem) { outcome = 'unclear'; return res.json({ kind: 'ask', message: mapped.problem, options: [] }); }
                query = mapped.query;
            }
            if (query.kind === 'other') { outcome = 'other'; return res.json({ kind: 'other' }); }
            const named = expenseChat.resolveNames(query, ctx);
            if (named.ask) { outcome = 'unclear'; return res.json({ kind: 'ask', query: named.query, ...named.ask }); }
            const result = await answer(named.query, ctx);
            if (result.kind === 'add') outcome = 'add';
            else if (result.kind === 'ask') outcome = 'unclear';
            res.json(result);
        } catch (err) {
            if (!(err instanceof LlmError)) {
                outcome = 'error';
                console.error('[ask] failed:', err.name, err.code ?? '');
                return res.status(500).json({ error: 'Failed to answer' });
            }
            outcome = err.code;
            const [status, message] = ASK_ERRORS[err.code] ?? ASK_ERRORS.unavailable;
            res.status(status).json({ error: err.code, message });
        } finally {
            // Never the question, the model's answer or what was found.
            console.log(`[ask] user=${req.user.id} ms=${Date.now() - started} outcome=${outcome}`);
        }
    });

module.exports = router;
