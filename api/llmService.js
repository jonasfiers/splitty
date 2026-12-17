// The home language model (2026-12-10): Ollama behind the private proxy, at
// LLM_URL. Callers: sentenceExpense and expenseChat, both via routes/admin.js; the eval
// runner (scripts/llm-eval/run.js) uses it too. Over https with a public
// wildcard certificate, so Node's own CA list verifies it.
//
// At most one request of Splitty's at a time: the model is shared with Home
// Assistant's voice assistant and has one slot, so a second one is refused
// ('busy') rather than queued behind it.

// Shared with Home Assistant and Klets. Ollama keeps one loaded copy per
// model + context size + keep_alive: any other name, a num_ctx or another
// keep_alive here makes it load a second 19 GB copy, which does not fit.
// So: this name, keep_alive -1, and no num_ctx.
const MODEL = 'qwen3-ha';
const DEFAULT_TIMEOUT_MS = 20000;

class LlmError extends Error {
    // code: 'unavailable' | 'timeout' | 'busy' | 'unreadable'
    constructor(code, detail) {
        super(detail ? `${code}: ${detail}` : code);
        this.code = code;
    }
}

let inFlight = false;

// Asks the model for a JSON answer matching `schema`; answers the parsed
// object, or throws an LlmError. Never logs the prompt or the answer.
async function chatJson({ system, user, schema, timeoutMs = DEFAULT_TIMEOUT_MS, url = process.env.LLM_URL }) {
    if (!url) throw new LlmError('unavailable', 'LLM_URL not set');
    if (inFlight) throw new LlmError('busy');
    inFlight = true;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
        let res;
        try {
            res = await fetch(`${url.replace(/\/+$/, '')}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: MODEL,
                    keep_alive: -1,
                    stream: false,
                    format: schema,
                    options: { temperature: 0, num_predict: 300 },
                    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
                }),
                signal: abort.signal,
                redirect: 'error',
            });
        } catch (err) {
            if (abort.signal.aborted) throw new LlmError('timeout');
            throw new LlmError('unavailable', err.cause?.code || err.message);
        }
        if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            throw new LlmError('unavailable', `HTTP ${res.status}`);
        }
        let body;
        try { body = await res.json(); } catch {
            if (abort.signal.aborted) throw new LlmError('timeout');
            throw new LlmError('unreadable', 'not JSON');
        }
        try { return JSON.parse(body?.message?.content); } catch { throw new LlmError('unreadable', 'content not JSON'); }
    } finally {
        clearTimeout(timer);
        inFlight = false;
    }
}

module.exports = { chatJson, LlmError, MODEL };
