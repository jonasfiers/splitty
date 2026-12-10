const router = require('express').Router();
const { userServiceNeo4j, groupServiceNeo4j, categoryServiceNeo4j, currencyServiceNeo4j } = require('../crudService');
const requireAdmin = require('../middleware/requireAdmin');
const { sentenceLimiter } = require('../middleware/rateLimiter');
const { chatJson, LlmError } = require('../llmService');
const sentenceExpense = require('../sentenceExpense');

// Mounted behind the auth middleware. Admin-only routes use middleware/requireAdmin.

// Whether the signed-in user is an admin. Open to every signed-in user: the
// app uses it only to decide what to show; the server enforces the role on
// each admin route itself.
router.get('/me', async (req, res) => {
    try {
        const role = await userServiceNeo4j.getRole(req.user.id);
        const isAdmin = role === 'admin';
        res.json({ isAdmin, sentenceExpense: isAdmin && sentenceOn() });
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

// EXPENSE FROM A SENTENCE (2026-12-10) — admins only, and only while
// LLM_URL is set. The home model reads the sentence (llmService.js);
// sentenceExpense.js maps its answer onto the expense form, which the user
// checks and saves as usual: nothing is saved here. One log line per model
// call, never the sentence, the prompt or the answer.
const sentenceOn = () => Boolean(process.env.LLM_URL);
const SENTENCE_ERRORS = {
    unavailable: [503, 'The assistant isn\'t available right now. Fill in the form yourself.'],
    timeout: [504, 'The assistant took too long. Fill in the form yourself, or try again.'],
    busy: [429, 'The assistant is busy, try again in a moment.'],
    unreadable: [422, 'The assistant couldn\'t make an expense of that. Try saying it differently, or fill in the form yourself.'],
};

// The sentence checked and the group's context loaded (res.locals.ctx),
// before the rate limit: a request that never reaches the model does not count.
async function sentenceContext(req, res, next) {
    const groupId = typeof req.body?.groupId === 'string' ? req.body.groupId : '';
    const { sentence, error } = sentenceExpense.cleanSentence(req.body?.sentence);
    if (error) return res.status(400).json({ error });
    if (!groupId) return res.status(400).json({ error: 'Pick a group first.' });
    try {
        const group = await groupServiceNeo4j.getGroupById(groupId, req.user.id);
        if (!group.success) return res.status(404).json({ error: 'Group not found' });
        const [{ categories }, { currencies }] = await Promise.all([
            categoryServiceNeo4j.getAllCategories(groupId),
            currencyServiceNeo4j.getAllCurrencies(),
        ]);
        const g = group.groups[0];
        res.locals.ctx = {
            today: sentenceExpense.pickToday(req.body?.today),
            meId: req.user.id,
            members: g.members.map(m => ({ id: m.id, name: m.name })),
            groupIso: g.iso,
            // The form's currency (what an amount without one is in), if enabled.
            defaultIso: currencies.some(c => c.iso === req.body?.currencyIso) ? req.body.currencyIso : g.iso,
            // Codes only: sentenceExpense.js names them (symbol, English name) with Intl.
            currencies: currencies.map(c => ({ iso: c.iso })),
            // Expenses go in a leaf category: no parents in the list.
            categories: categories.filter(c => !categories.some(x => x.parentId === c.id)).map(c => ({ id: c.id, name: c.name })),
            sentence,
        };
        next();
    } catch (err) {
        console.error('[sentence] context:', err.message);
        res.status(500).json({ error: 'Failed to read the sentence' });
    }
}

router.post('/expense-from-sentence', requireAdmin,
    (req, res, next) => (sentenceOn() ? next() : res.status(404).json({ error: 'Not available' })),
    sentenceContext,
    sentenceLimiter,
    async (req, res) => {
        const { ctx } = res.locals;
        const started = Date.now();
        let outcome = 'ok', flags = 0;
        try {
            const [system, user] = sentenceExpense.buildMessages(ctx);
            const timeoutMs = Number(process.env.LLM_TIMEOUT_MS) || undefined;
            const raw = await chatJson({ system: system.content, user: user.content, schema: sentenceExpense.SCHEMA, timeoutMs });
            const result = sentenceExpense.mapResult(raw, ctx);
            if (!result) throw new LlmError('unreadable');
            flags = result.flags.length;
            if (result.filled.length === 0) {
                outcome = 'unreadable';
                const [status, message] = SENTENCE_ERRORS.unreadable;
                return res.status(status).json({ error: 'unreadable', message, flags: result.flags });
            }
            res.json(result);
        } catch (err) {
            if (!(err instanceof LlmError)) {
                outcome = 'error';
                console.error('[sentence] failed:', err.name);
                return res.status(500).json({ error: 'Failed to read the sentence' });
            }
            outcome = err.code;
            const [status, message] = SENTENCE_ERRORS[err.code] ?? SENTENCE_ERRORS.unavailable;
            res.status(status).json({ error: err.code, message });
        } finally {
            console.log(`[sentence] user=${req.user.id} ms=${Date.now() - started} outcome=${outcome} flags=${flags}`);
        }
    });

module.exports = router;
