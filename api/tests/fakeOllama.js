// A made-up Ollama for the sentence tests (2026-12-10): just POST /api/chat,
// recording every request body. What it answers is set per test:
//   fake.reply = { answer }          the model's JSON answer (an object)
//   fake.reply = { content }         message.content as it is (garbage)
//   fake.reply = { status }          an error status (502 as nginx on CT115 does)
//   fake.lookup = { … }              set: the answer to "which lookup is this?"
//                                    (expenseChat.js), so `reply` is only for
//                                    the call that reads an expense
//   fake.reply.delayMs               answer that much later
const http = require('node:http');

async function startFakeOllama() {
    const requests = [];
    const fake = { requests, reply: { answer: {} } };
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', c => chunks.push(c)).on('end', () => {
            let body = null;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* recorded as null */ }
            requests.push({ method: req.method, path: req.url, body });
            const { answer, content, status, delayMs = 0 } = fake.lookup && body?.format?.properties?.a_kind ? { answer: fake.lookup } : fake.reply;
            setTimeout(() => {
                if (res.destroyed) return;
                if (status) { res.writeHead(status, { 'content-type': 'text/html' }); return res.end('<html>Bad Gateway</html>'); }
                if (req.method !== 'POST' || req.url !== '/api/chat') { res.writeHead(404); return res.end(); }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    model: body?.model, done: true, done_reason: 'stop',
                    message: { role: 'assistant', content: content ?? JSON.stringify(answer) },
                }));
            }, delayMs);
        });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    fake.url = `http://127.0.0.1:${server.address().port}`;
    fake.close = () => new Promise(r => { server.closeAllConnections?.(); server.close(r); });
    return fake;
}

module.exports = { startFakeOllama };
