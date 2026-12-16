// Push subscriptions (2026-12-16): the server sends requests to the address a
// client gives, so only the browsers' own push services are taken.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, stopApi, createUser, run } = require('./helpers');
const { isPushEndpoint } = require('../pushHosts');

const keys = { p256dh: 'BPk', auth: 'abc' };
let ann;
before(async () => { await setup(); ann = await createUser('Ann'); });
after(stopApi);
const subscribe = endpoint => ann.api.post('/notifications/subscribe', { subscription: { endpoint, keys } });
const stored = async () => (await run('MATCH (:User {id: $id})-[:HAS_SUBSCRIPTION]->(s) RETURN s.endpoint AS e', { id: ann.id })).records.map(r => r.get('e'));

test('the browsers’ push services are allowed', () => {
    for (const ok of [
        'https://fcm.googleapis.com/fcm/send/abc:def', 'https://fcm.googleapis.com/wp/abc',
        'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://web.push.apple.com/QAbc',
        'https://wns2-am3p.notify.windows.com/w/?token=abc',
    ]) assert.equal(isPushEndpoint(ok), true, ok);
});

test('any other address is not', () => {
    for (const bad of [
        undefined, null, 7, '', 'nonsense', {}, 'https://127.0.0.1/', 'https://[::1]/', 'https://vault.example.org/',
        'http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://user@fcm.googleapis.com/x',
        'https://fcm.googleapis.com@evil.example/x', 'https://fcm.googleapis.com.evil.example/x',
        'https://evilfcm.googleapis.com/x', 'https://evilpush.apple.com/x', 'https://push.apple.com.evil.example/x',
        'https://evil.example/?https://web.push.apple.com/',
        `https://fcm.googleapis.com/${'a'.repeat(2048)}`,
    ]) assert.equal(isPushEndpoint(bad), false, String(bad).slice(0, 80));
});

test('subscribing to another address is refused and nothing is stored', async () => {
    for (const bad of ['https://127.0.0.1:7474/', 'https://push.example.test/1', undefined]) {
        assert.equal((await subscribe(bad)).status, 400);
    }
    assert.equal((await ann.api.post('/notifications/subscribe', {})).status, 400);
    assert.equal((await ann.api.post('/notifications/subscribe', { subscription: { endpoint: 'https://web.push.apple.com/a' } })).status, 400);
    assert.deepEqual(await stored(), []);
});

test('a real one is stored once, up to 20 devices', async () => {
    const at = n => `https://fcm.googleapis.com/fcm/send/${n}`;
    for (let n = 0; n < 20; n++) assert.equal((await subscribe(at(n))).status, 200);
    assert.equal((await subscribe(at(3))).status, 200); // a known device again
    assert.equal((await subscribe(at(20))).status, 409);
    assert.equal((await stored()).length, 20);
});
