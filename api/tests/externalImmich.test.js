// The guard for other Immich servers (externalImmich.js, 2026-12-03), in
// this process, without the API: which addresses count as public, which
// links are refused, and what a request does against a local https server
// that misbehaves (redirects, wrong types, too much, too slow, a changing DNS
// answer). The local server is on 127.0.0.1, which the real address check
// refuses; these tests make their own client whose `classify` lets exactly
// 127.0.0.1 through, so everything else runs as in production.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const ext = require('../externalImmich');
const { makeCerts } = require('./fakeImmich');

const { addressProblem, hostnameProblem, parseExternalLink, testHatch, guardedLookup, createClient, FetchError, LIMITS } = ext;

// ── Addresses ──

test('addresses: only global unicast is public, in every notation', () => {
    const notPublic = [
        // IPv4 special-purpose
        '0.0.0.0', '0.1.2.3', '10.0.0.1', '10.255.255.255', '100.64.0.1', '100.100.100.100', '100.127.255.255',
        '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.0.0.8', '192.0.2.1',
        '192.88.99.1', '192.168.0.1', '192.168.0.254', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9',
        '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
        // IPv6 outside 2000::/3, and the special blocks inside it
        '::', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:8.8.8.8',
        '::127.0.0.1', '::0.0.0.1', '0::ffff:192.168.0.1', '64:ff9b::7f00:1', '64:ff9b::808:808', '64:ff9b:1::1',
        '100::1', 'fc00::1', 'fd7a:115c:a1e0::1', 'fe80::1', 'FE80::abcd', 'febf::1', 'fec0::1', 'ff02::1', 'ff0e::1',
        '2001::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:2::1', '2001:10::1', '2001:db8::1', '2001:DB8:ffff::1',
        '2002:7f00:1::1', '2002:c0a8:1::1', '3fff::1', '2620:4f:8000::1', '4000::1', 'e000::1',
        // not IP addresses at all, or odd notations a resolver never returns
        '', 'localhost', '2130706433', '0x7f000001', '0177.0.0.1', '127.1', '127.0.0.01', '1.2.3.256', '1.2.3',
        'fe80::1%eth0', '::1%1', '1:2:3:4:5:6:7:8:9', '[::1]', ' 8.8.8.8',
    ];
    for (const ip of notPublic) assert.ok(addressProblem(ip), `${ip} must not count as public`);
    const isPublic = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0',
        '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '223.255.255.255', '11.0.0.1',
        '2606:4700:4700::1111', '2a00:1450:4001:82f::200e', '2001:4860:4860::8888', '2001:200::1', '2c0f:fb50::1'];
    for (const ip of isPublic) assert.equal(addressProblem(ip), null, `${ip} is public`);
    assert.match(addressProblem('100.101.102.103'), /Tailscale/);
    assert.match(addressProblem('::ffff:192.168.0.1'), /IPv4-mapped/);
    assert.match(addressProblem('64:ff9b::c0a8:1'), /NAT64/);
});

// ── Links ──

test('links: only https on 443 to a real public name, as a shared-album path', () => {
    const ok = parseExternalLink(' https://Photos.Example.org/share/AbC_123-x ');
    assert.deepEqual(ok, { origin: 'https://photos.example.org', hostname: 'photos.example.org', shareKey: 'AbC_123-x' });
    assert.deepEqual(parseExternalLink('https://photos.example.org:443/s/my-trip/'), { origin: 'https://photos.example.org', hostname: 'photos.example.org', shareSlug: 'my-trip' });
    assert.equal(parseExternalLink('https://bücher.ch/share/k').origin, 'https://xn--bcher-kva.ch', 'international names as punycode');

    const refused = [
        'http://photos.example.org/share/k',
        'ftp://photos.example.org/share/k',
        'https://photos.example.org:8443/share/k',
        'https://photos.example.org:80/share/k',
        'https://user:pw@photos.example.org/share/k',
        'https://user@photos.example.org/share/k',
        'https://127.0.0.1/share/k',
        'https://2130706433/share/k',         // decimal
        'https://0x7f000001/share/k',         // hex
        'https://0177.0.0.1/share/k',         // octal
        'https://0x7f.1/share/k',             // mixed short form
        'https://127.1/share/k',
        'https://192.168.0.254/share/k',
        'https://100.100.100.100/share/k',
        'https://[::1]/share/k',
        'https://[::ffff:127.0.0.1]/share/k',
        'https://[fd7a:115c:a1e0::1]/share/k',
        'https://[2606:4700:4700::1111]/share/k', // even a public IPv6 literal: names only
        'https://8.8.8.8/share/k',               // ... and a public IPv4 literal
        'https://localhost/share/k',
        'https://immich.localhost/share/k',
        'https://immich.local/share/k',
        'https://immich.internal/share/k',
        'https://immich.lan/share/k',
        'https://router.home.arpa/share/k',
        'https://1.0.0.127.in-addr.arpa/share/k',
        'https://immich/share/k',              // one label: the resolver's search domain would be tried
        'https://photos.example.org./share/k',  // trailing dot
        'https://photos.example.123/share/k',
        'https://-bad.example.org/share/k',
        `https://${'a'.repeat(64)}.example.org/share/k`,
        `https://${'a.'.repeat(130)}org/share/k`,
        'https://photos.example.org/',
        'https://photos.example.org/albums/123',
        'https://photos.example.org/api/shared-links/me',
        'https://photos.example.org/share/k/extra',
        'https://photos.example.org/share/a%2F..%2Fadmin',
        'https://photos.example.org/share/' + 'k'.repeat(201),
        'https://photos.example.org/share/../../api/users',
        `https://photos.example.org/share/${'k'.repeat(3000)}`,
        'not a link', '', null, undefined, 42,
    ];
    for (const link of refused) {
        assert.throws(() => parseExternalLink(link), e => e instanceof FetchError && e.status === 400, String(link));
    }
});

test('hostnames: names only, at least two labels, no local-only names', () => {
    for (const h of ['photos.example.org', 'a.b.c.example.com', 'immich.xn--p1ai', 'x1.io']) assert.equal(hostnameProblem(h), null, h);
    for (const h of ['127.0.0.1', '[::1]', 'localhost', 'immich', 'a.local', 'b.test', 'c.invalid', 'd.onion', 'e.example', 'f.123', 'g.', '', 'h..org', 'a_b.org']) {
        assert.ok(hostnameProblem(h), h);
    }
});

// ── The test hatch ──

test('the test hatch works only under the test harness with the test database', () => {
    const spec = 'photos.example.org=127.0.0.1:44321';
    const harness = { NODE_ENV: 'test', NEO4J_URI: 'bolt://127.0.0.1:7697', SPLITTY_TEST_IMMICH_HOST: spec };
    assert.deepEqual(testHatch(harness), { hostname: 'photos.example.org', port: 44321 });
    // Production-like settings: ignored.
    for (const env of [
        { ...harness, NODE_ENV: 'production' },
        { ...harness, NODE_ENV: undefined },
        { ...harness, NEO4J_URI: 'bolt://localhost:7687' },
        { ...harness, NEO4J_URI: 'bolt://127.0.0.1:7687' },
        { ...harness, NEO4J_URI: undefined },
        { NEO4J_URI: 'bolt://127.0.0.1:7697', SPLITTY_TEST_IMMICH_HOST: spec },
    ]) assert.equal(testHatch(env), null, JSON.stringify(env));
    // Only to 127.0.0.1, only a public-looking name, only a real port.
    for (const bad of ['photos.example.org=10.0.0.1:44321', 'photos.example.org=192.168.0.254:2283', 'localhost=127.0.0.1:44321',
        'photos.example.org=127.0.0.1:99999', 'photos.example.org=127.0.0.1:80', 'photos.example.org=127.0.0.1', '=127.0.0.1:44321',
        'photos.example.org=127.0.0.1:44321,other.org=127.0.0.1:1234']) {
        assert.equal(testHatch({ ...harness, SPLITTY_TEST_IMMICH_HOST: bad }), null, bad);
    }
    // This test process is not the API under the harness: no hatch here.
    const lookup = guardedLookup({ resolve: () => [{ address: '127.0.0.1', family: 4 }] });
    return new Promise(done => lookup('photos.example.org', {}, err => { assert.ok(err instanceof FetchError); done(); }));
});

// ── The lookup: every address checked, then exactly those used ──

const lookupOnce = (lookup, host, options = {}) => new Promise(resolve => lookup(host, options, (err, address, family) => resolve({ err, address, family })));

test('lookup: refuses if any address is not public; hands over exactly the checked ones', async () => {
    const answers = list => ({ resolve: async () => list.map(address => ({ address, family: net.isIP(address) })) });
    let r = await lookupOnce(guardedLookup(answers(['8.8.8.8', '192.168.0.254'])), 'photos.example.org');
    assert.ok(r.err instanceof FetchError, 'one private address among public ones');
    assert.match(r.err.reason, /192\.168\.0\.254/);
    r = await lookupOnce(guardedLookup(answers(['2606:4700::1', 'fd7a:115c:a1e0::5'])), 'photos.example.org');
    assert.ok(r.err, 'one tailnet IPv6 address');
    r = await lookupOnce(guardedLookup(answers(['::ffff:127.0.0.1'])), 'photos.example.org');
    assert.ok(r.err, 'IPv4-mapped loopback');
    r = await lookupOnce(guardedLookup(answers([])), 'photos.example.org');
    assert.ok(r.err, 'no address');
    r = await lookupOnce(guardedLookup(answers(['not-an-ip'])), 'photos.example.org');
    assert.ok(r.err, 'garbage from the resolver');
    r = await lookupOnce(guardedLookup({ resolve: async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); } }), 'photos.example.org');
    assert.ok(r.err instanceof FetchError);
    r = await lookupOnce(guardedLookup(answers(['8.8.8.8'])), 'localhost');
    assert.ok(r.err, 'a local-only name is refused before resolving');

    r = await lookupOnce(guardedLookup(answers(['8.8.8.8', '2606:4700::1'])), 'photos.example.org');
    assert.deepEqual([r.err, r.address, r.family], [null, '8.8.8.8', 4]);
    r = await lookupOnce(guardedLookup(answers(['8.8.8.8', '2606:4700::1'])), 'photos.example.org', { all: true });
    assert.deepEqual(r.address, [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1', family: 6 }]);
});

// ── Requests against a local https server ──

let certs, server, hits, port, handler;
before(async () => {
    certs = makeCerts(['photos.example.org']);
    hits = [];
    server = https.createServer(certs.certs['photos.example.org'], (req, res) => { hits.push(req.url); handler(req, res); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
});
after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    fs.rmSync(certs.dir, { recursive: true, force: true });
});

const ORIGIN = 'https://photos.example.org';
const quiet = { warn() {}, log() {} };
// A client whose only difference from production: 127.0.0.1 counts as public.
function localClient({ resolve, limits = {}, ca = certs.ca, ...rest } = {}) {
    return createClient({
        resolve: resolve || (async () => [{ address: '127.0.0.1', family: 4 }]),
        classify: ip => (ip === '127.0.0.1' ? null : addressProblem(ip)),
        ca, port, hatch: null, deny: [], log: quiet,
        limits: { ...LIMITS, connectMs: 2000, headersMs: 1500, bodyMs: 2500, ...limits },
        ...rest,
    });
}
const json = (res, body, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
const rejectsWith = (p, status, re) => assert.rejects(p, e => e instanceof FetchError && e.status === status && (!re || re.test(`${e.message} ${e.reason}`)));

test('a normal JSON answer, with the key only in the query string', async () => {
    hits.length = 0;
    handler = (req, res) => json(res, { type: 'ALBUM', url: req.url, host: req.headers.host });
    const c = localClient();
    const body = await c.get(ORIGIN, '/api/shared-links/me', { key: 'SECRET' });
    assert.equal(body.type, 'ALBUM');
    assert.equal(body.url, '/api/shared-links/me?key=SECRET');
    assert.equal(body.host, `photos.example.org:${port}`, 'Host is the name, not the address');
    c.close();
});

test('the certificate must be valid for the name: wrong name or unknown CA is refused', async () => {
    handler = (req, res) => json(res, {});
    hits.length = 0;
    // The name resolves to the server, but its certificate is for photos.example.org.
    const c = localClient();
    await rejectsWith(c.get('https://other.example.org', '/api/shared-links/me', { key: 'k' }), 502, /certificate/);
    // The system's CAs do not know the tests' CA.
    const d = localClient({ ca: null });
    await rejectsWith(d.get(ORIGIN, '/api/shared-links/me', { key: 'k' }), 502, /certificate/);
    assert.equal(hits.length, 0, 'no request got through');
    c.close(); d.close();
});

test('redirects are never followed', async () => {
    const target = [];
    const other = https.createServer(certs.certs['photos.example.org'], (req, res) => { target.push(req.url); json(res, {}); });
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    try {
        for (const status of [301, 302, 303, 307, 308]) {
            hits.length = 0;
            handler = (req, res) => { res.writeHead(status, { location: `https://photos.example.org:${other.address().port}/api/x`, 'content-type': 'application/json' }); res.end('{}'); };
            const c = localClient();
            await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', { key: 'k' }), 502, /redirect/);
            await rejectsWith(c.get(ORIGIN, '/api/assets/abc/thumbnail', { key: 'k' }, { kind: 'image', maxBytes: 1000 }), 502, /redirect/);
            assert.equal(hits.length, 2);
            c.close();
        }
        assert.equal(target.length, 0, 'the redirect target was never asked');
    } finally {
        other.closeAllConnections();
        await new Promise(r => other.close(r));
    }
});

test('JSON: content type, encoding and size are checked', async () => {
    const c = localClient({ limits: { breakerFailures: 100 } });
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 502, /content-type/);
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' }); res.end('xx'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 502, /content-encoding/);
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': '999999999' }); res.end('{}'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}, { maxBytes: 1000 }), 502, /content-length/);
    // No length given: counted while reading.
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('['); for (let i = 0; i < 200; i++) res.write('"xxxxxxxxxx",'); res.end('0]'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}, { maxBytes: 1000 }), 502, /body over/);
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{not json'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 502, /invalid JSON/);
    handler = (req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 410);
    handler = (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); };
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 502, /status 500/);
    c.close();
});

test('images: only raster types, never SVG or HTML; capped in size', async () => {
    const c = localClient({ limits: { breakerFailures: 100 } });
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); };
    const ok = await c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 1000 });
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), png);
    for (const type of ['image/svg+xml', 'image/svg+xml; charset=utf-8', 'text/html', 'application/octet-stream', 'video/mp4', 'image/x-icon', '']) {
        handler = (req, res) => { res.writeHead(200, type ? { 'content-type': type } : {}); res.end('<svg onload="alert(1)"/>'); };
        await rejectsWith(c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 1000 }), 502, /content-type/);
    }
    // Declared too big: refused before the body.
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': '5000' }); res.end(Buffer.alloc(5000)); };
    await rejectsWith(c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 1000 }), 502, /content-length/);
    // Not declared: counted while reading, refused past the cap.
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.write(Buffer.alloc(800)); res.end(Buffer.alloc(800)); };
    await rejectsWith(c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 1000 }), 502, /body over/);
    assert.equal(c._state().active, 0, 'the slot is given back');
    c.close();
});

test('timeouts: no answer, and an answer that never finishes', async () => {
    const c = localClient({ limits: { headersMs: 300, bodyMs: 600, breakerFailures: 100 } });
    handler = () => { /* never answers */ };
    let t = Date.now();
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 504, /timeout \(headers\)/);
    assert.ok(Date.now() - t < 1500);
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"a":'); };
    t = Date.now();
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 504, /timeout \(body\)/);
    assert.ok(Date.now() - t < 1500);
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.write(Buffer.alloc(10)); };
    await rejectsWith(c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 1000 }), 504, /timeout \(body\)/);
    assert.equal(c._state().active, 0);
    c.close();
    server.closeAllConnections();
});

test('only /api paths from the fixed templates; only stored origins that pass the checks', async () => {
    hits.length = 0;
    handler = (req, res) => json(res, {});
    const c = localClient();
    for (const p of ['/api/../admin', '/api/assets/../../x', '/admin', '/api', '/api/x?y=1', '/api/x#y', '/api/%2e%2e/x', 'api/x', '//evil.example/api/x', '/api/a b']) {
        await rejectsWith(c.get(ORIGIN, p, {}), 404, /path refused/);
    }
    for (const o of ['http://photos.example.org', 'https://127.0.0.1', 'https://[::1]', 'https://photos.example.org:8443', 'https://u@photos.example.org',
        'https://localhost', 'https://photos.example.org/', 'https://photos.example.org/share/x', '', null]) {
        await rejectsWith(c.get(o, '/api/shared-links/me', {}), 502, /not usable/);
    }
    assert.equal(hits.length, 0);
    c.close();
});

test('the real address check refuses this local server, whatever the name', async () => {
    hits.length = 0;
    handler = (req, res) => json(res, {});
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
        const c = createClient({ resolve: async () => [{ address, family: net.isIP(address) }], ca: certs.ca, port, hatch: null, deny: [], log: quiet });
        await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', { key: 'k' }), 502, /loopback|IPv4-mapped/);
        c.close();
    }
    assert.equal(hits.length, 0, 'not one request reached it');
});

test('DNS rebinding: each connection is checked on its own answer, and connects to exactly that', async () => {
    hits.length = 0;
    handler = (req, res) => json(res, { ok: true });
    // A name that answers "public" (127.0.0.1 counts as public here) first,
    // then a LAN address: the classic rebinding trick.
    const answers = ['127.0.0.1', '192.168.0.254', '127.0.0.1'];
    let asked = 0;
    const c = localClient({ resolve: async () => [{ address: answers[asked++], family: 4 }] });
    assert.deepEqual(await c.get(ORIGIN, '/api/shared-links/me', {}), { ok: true });
    assert.equal(asked, 1, 'one lookup for one connection: none between check and connect');
    await rejectsWith(c.get(ORIGIN, '/api/shared-links/me', {}), 502, /192\.168\.0\.254 is private/);
    assert.equal(asked, 2);
    assert.equal(hits.length, 1, 'the rebound request never reached anything');
    // Mixed answers (one public, one private) are refused as a whole.
    let mixedAsked = 0;
    const d = localClient({ resolve: async () => { mixedAsked++; return [{ address: '127.0.0.1' }, { address: '10.1.2.3' }]; } });
    await rejectsWith(d.get(ORIGIN, '/api/shared-links/me', {}), 502, /10\.1\.2\.3/);
    assert.equal(hits.length, 1);
    assert.equal(mixedAsked, 1);
    c.close(); d.close();
});

test('the connection goes to the checked address only (no second lookup by Node)', async () => {
    // If anything resolved the name again, it would use the system resolver
    // and fail (photos.example.org is not 127.0.0.1 in real DNS). The request
    // succeeding with the hook's answer shows the hook is the only lookup.
    hits.length = 0;
    handler = (req, res) => json(res, { ok: 1 });
    const seen = [];
    const c = localClient({ resolve: async h => { seen.push(h); return [{ address: '127.0.0.1', family: 4 }]; } });
    await c.get(ORIGIN, '/api/x', {});
    await c.get(ORIGIN, '/api/y', {});
    assert.deepEqual(seen, ['photos.example.org', 'photos.example.org']);
    assert.equal(hits.length, 2);
    c.close();
});

test('circuit breaker: after repeated failures the server is left alone for a while', async () => {
    hits.length = 0;
    handler = (req, res) => { res.writeHead(502, { 'content-type': 'application/json' }); res.end('{}'); };
    const c = localClient({ limits: { breakerFailures: 3, breakerOpenMs: 60_000 } });
    for (let i = 0; i < 3; i++) await rejectsWith(c.get(ORIGIN, '/api/x', {}), 502);
    await rejectsWith(c.get(ORIGIN, '/api/x', {}), 503, /tries again/);
    assert.equal(hits.length, 3, 'the fourth was not sent');
    // A revoked link (401) or a missing photo (404) is not the server failing.
    const d = localClient({ limits: { breakerFailures: 2 } });
    handler = (req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}'); };
    for (let i = 0; i < 4; i++) await rejectsWith(d.get(ORIGIN, '/api/x', {}), 404);
    c.close(); d.close();
});

test('concurrency: at most perOrigin requests to one server at once; the rest wait', async () => {
    let now = 0, max = 0;
    handler = (req, res) => { now++; max = Math.max(max, now); setTimeout(() => { now--; json(res, {}); }, 100); };
    const c = localClient({ limits: { perOrigin: 2, global: 3 } });
    await Promise.all(Array.from({ length: 7 }, () => c.get(ORIGIN, '/api/x', {})));
    assert.equal(max, 2);
    // A full queue answers 503 at once.
    const d = localClient({ limits: { perOrigin: 1, global: 1, maxQueue: 1, queueMs: 5000 } });
    const results = await Promise.allSettled([d.get(ORIGIN, '/api/x', {}), d.get(ORIGIN, '/api/x', {}), d.get(ORIGIN, '/api/x', {})]);
    assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected']);
    assert.equal(results[2].reason.status, 503);
    c.close(); d.close();
});

// ── Review fixes (2026-12-03): every way a request can end gives its slot back ──

const tls = require('node:tls');
// A TLS server that answers with raw bytes (`onRequest(socket, firstData)`),
// for answers Node's own http server would never send.
async function rawServer(onRequest) {
    const srv = tls.createServer(certs.certs['photos.example.org'], s => {
        s.on('error', () => {});
        s.once('data', d => onRequest(s, String(d)));
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    return { port: srv.address().port, close: () => new Promise(r => srv.close(r)), srv };
}
const settles = (p, ms) => Promise.race([p.then(() => 'resolved', e => e), new Promise(r => setTimeout(() => r('NOT SETTLED'), ms))]);

test('a 101 answer, a socket closed before answering, and a 1xx flood all end the request and free the slot', async () => {
    const cases = {
        upgrade: s => s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'),
        closed: s => s.destroy(),
        halfClosed: s => s.end(),
        flood: s => { const t = setInterval(() => { if (s.destroyed) return clearInterval(t); s.write('HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </x>\r\n\r\n'); }, 20); s.on('close', () => clearInterval(t)); },
    };
    for (const [name, answer] of Object.entries(cases)) {
        const raw = await rawServer(answer);
        // Generous deadlines: the request must end by itself, well before them.
        const c = createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: ip => (ip === '127.0.0.1' ? null : addressProblem(ip)),
            ca: certs.ca, port: raw.port, hatch: null, deny: [], log: quiet, limits: { ...LIMITS, global: 2, perOrigin: 2, headersMs: 5000, bodyMs: 8000 } });
        const outcomes = await Promise.all([1, 2].map(() => settles(c.get(ORIGIN, '/api/shared-links/me', { key: 'k' }), 3000)));
        for (const o of outcomes) assert.ok(o instanceof FetchError && o.status === 502, `${name}: ${o?.reason || o}`);
        assert.equal(c._state().active, 0, `${name}: both slots are free again`);
        // And the client still works for an innocent server.
        handler = (req, res) => json(res, { ok: true });
        const good = createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: ip => (ip === '127.0.0.1' ? null : addressProblem(ip)),
            ca: certs.ca, port, hatch: null, deny: [], log: quiet });
        assert.deepEqual(await good.get(ORIGIN, '/api/x', {}), { ok: true });
        c.close(); good.close();
        raw.srv.close();
    }
});

test('even when Node reports nothing, the deadline ends the request and frees the slot', async () => {
    // Headers sent, then silence: no event will ever come.
    const raw = await rawServer(s => s.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{'));
    const c = createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: () => null,
        ca: certs.ca, port: raw.port, hatch: null, deny: [], log: quiet, limits: { ...LIMITS, headersMs: 300, bodyMs: 600 } });
    const o = await settles(c.get(ORIGIN, '/api/x', {}), 2000);
    assert.ok(o instanceof FetchError && o.status === 504, String(o?.reason || o));
    assert.equal(c._state().active, 0);
    c.close();
    raw.srv.close();
});

test('a server that answers fast but drips its body opens the breaker', async () => {
    handler = (req, res) => { res.writeHead(200, { 'content-type': req.url.includes('thumbnail') ? 'image/jpeg' : 'application/json' }); res.write(req.url.includes('thumbnail') ? Buffer.alloc(10) : '{'); };
    hits.length = 0;
    const c = localClient({ limits: { headersMs: 300, bodyMs: 400, breakerFailures: 2 } });
    await rejectsWith(c.get(ORIGIN, '/api/x', {}), 504, /timeout \(body\)/);
    await rejectsWith(c.get(ORIGIN, '/api/assets/a/thumbnail', {}, { kind: 'image', maxBytes: 1000 }), 504, /timeout \(body\)/);
    await rejectsWith(c.get(ORIGIN, '/api/x', {}), 503, /tries again/);
    assert.equal(hits.length, 2, 'the third was not sent');
    assert.equal(c._state().active, 0);
    c.close();
    server.closeAllConnections();
});

test('images are read whole within the slot: a caller that never reads blocks nothing', async () => {
    const jpeg = Buffer.alloc(1_500_000, 65);
    const names = ['a.example.org', 'b.example.org', 'c.example.org', 'good.example.org'];
    const several = makeCerts(names);
    const contexts = Object.fromEntries(names.map(n => [n, tls.createSecureContext(several.certs[n])]));
    const srv = https.createServer({ ...several.certs[names[0]], SNICallback: (n, cb) => cb(null, contexts[n]) }, (req, res) => {
        if (req.url.includes('thumbnail')) { res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': jpeg.length }); return res.end(jpeg); }
        json(res, { ok: true });
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const c = createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: () => null, ca: several.ca, port: srv.address().port,
        hatch: null, deny: [], log: quiet, limits: { ...LIMITS, global: 8, perOrigin: 3, queueMs: 500 } });
    // Three rounds of 8 images from three servers, never read by anyone.
    const held = [];
    for (let round = 0; round < 3; round++) {
        for (const h of ['a', 'a', 'a', 'b', 'b', 'b', 'c', 'c']) held.push(await c.get(`https://${h}.example.org`, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 2_000_000 }));
        assert.equal(c._state().active, 0, 'no slot is held by an unread image');
        assert.deepEqual(await c.get('https://good.example.org', '/api/x', {}), { ok: true }, 'another server is not blocked');
    }
    // What the caller gets is the whole image, with its length.
    const img = held[0];
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(img.headers.get('content-length'), String(jpeg.length));
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), jpeg);
    c.close();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    fs.rmSync(several.dir, { recursive: true, force: true });
});

test('many servers one after another: no waiting on idle connections', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `h${i}.example.org`);
    const many = makeCerts(names);
    const contexts = Object.fromEntries(names.map(n => [n, tls.createSecureContext(many.certs[n])]));
    const srv = https.createServer({ ...many.certs[names[0]], SNICallback: (n, cb) => cb(null, contexts[n]) }, (req, res) => json(res, {}));
    srv.keepAliveTimeout = 120_000; // the server would happily keep them open
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const c = createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: () => null,
        ca: many.ca, port: srv.address().port, hatch: null, deny: [], log: quiet, limits: { ...LIMITS, global: 8 } });
    for (const n of names) {
        const t = Date.now();
        await c.get(`https://${n}`, '/api/x', {});
        assert.ok(Date.now() - t < 2000, `${n} took ${Date.now() - t} ms`);
    }
    c.close();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    fs.rmSync(many.dir, { recursive: true, force: true });
});

test('breakers of quiet servers are forgotten', async () => {
    handler = (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); };
    const c = localClient({ limits: { breakerFailures: 1, breakerOpenMs: 1 } });
    const realNow = Date.now;
    try {
        await rejectsWith(c.get('https://one.example.org', '/api/x', {}), 502);
        assert.equal(c._state().breakers.size, 1);
        Date.now = () => realNow() + 120_000; // two minutes later
        await rejectsWith(c.get('https://two.example.org', '/api/x', {}), 502);
        assert.deepEqual([...c._state().breakers.keys()], ['https://two.example.org']);
    } finally {
        Date.now = realNow;
    }
    c.close();
});

// ── Addresses that are global but Jonas's own (IMMICH_EXTERNAL_DENY) ──

test('deny list: parsed strictly; its ranges are refused like private ones', async () => {
    const { parseDenyList, deniedBy } = ext;
    const nets = parseDenyList(' 2a02:1812:1422:9800::/64 , 81.82.83.84 ,198.51.100.0/24');
    assert.equal(nets.length, 3);
    assert.match(deniedBy('2a02:1812:1422:9800:1234:5678:9abc:def0', nets), /denied/);
    assert.match(deniedBy('81.82.83.84', nets), /denied/);
    assert.equal(deniedBy('81.82.83.85', nets), null);
    assert.equal(deniedBy('2a02:1812:1422:9801::1', nets), null);
    assert.deepEqual(parseDenyList(''), []);
    assert.deepEqual(parseDenyList(undefined), []);
    for (const bad of ['::ffff:81.82.83.84', '::ffff:81.82.83.84/128', '0::ffff:10.0.0.0/104', 'nonsense', '2a02:1812:1422:9800::/129', '1.2.3.4/33', '1.2.3.4/0', '1.2.3', '1.2.3.4,', '1.2.3.4/24/1', 'fe80::1%eth0/64', 'example.org', '1.2.3.4 5.6.7.8']) {
        assert.throws(() => parseDenyList(bad), Error, bad);
    }
    // In the lookup: a global address in a denied range is refused.
    const r = await lookupOnce(guardedLookup({ resolve: async () => [{ address: '2606:4700::1' }, { address: '2a02:1812:1422:9800::abcd' }], deny: nets }), 'photos.example.org');
    assert.ok(r.err instanceof FetchError);
    assert.match(r.err.reason, /denied/);
    // And for a whole request: no packet reaches the server.
    hits.length = 0;
    handler = (req, res) => json(res, {});
    const c = localClient({ deny: parseDenyList('127.0.0.1') });
    await rejectsWith(c.get(ORIGIN, '/api/x', {}), 502, /denied/);
    assert.equal(hits.length, 0);
    c.close();
    // A malformed list keeps the feature off (checked in a fresh process).
    const { execFileSync } = require('node:child_process');
    const probe = env => execFileSync(process.execPath, ['-e', "console.log(String(require('./externalImmich').configProblem()))"],
        { cwd: require('node:path').join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    assert.match(probe({ IMMICH_EXTERNAL_DENY: '10.0.0.0/8,oops' }), /IMMICH_EXTERNAL_DENY: .*oops/);
    assert.equal(probe({ IMMICH_EXTERNAL_DENY: '2a02:1812:1422:9800::/64' }), 'null');
});

// ── Proxies ──

test('HTTPS_PROXY / NODE_USE_ENV_PROXY never route these requests through a proxy', async () => {
    const http = require('node:http');
    const { execFile } = require('node:child_process');
    const seen = [];
    const proxy = http.createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.end(); });
    proxy.on('connect', (req, sock) => { seen.push(`CONNECT ${req.url}`); sock.destroy(); });
    await new Promise(r => proxy.listen(0, '127.0.0.1', r));
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    handler = (req, res) => json(res, { direct: true });
    // A child process, as the proxy settings are read when Node starts.
    const script = `
        const ext = require('./externalImmich');
        const c = ext.createClient({ resolve: async () => [{ address: '127.0.0.1', family: 4 }], classify: () => null,
            ca: require('fs').readFileSync(process.env.CA), port: Number(process.env.PORT), hatch: null, deny: [], log: { warn() {} } });
        c.get('https://photos.example.org', '/api/x', {}).then(b => { console.log(JSON.stringify(b)); process.exit(0); },
            e => { console.log('ERR ' + e.reason); process.exit(0); });`;
    const out = await new Promise((resolve, reject) => execFile(process.execPath, ['-e', script], {
        cwd: require('node:path').join(__dirname, '..'),
        env: { PATH: process.env.PATH, CA: certs.caFile, PORT: String(port), HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, NODE_USE_ENV_PROXY: '1', NO_PROXY: '' },
        timeout: 10_000,
    }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))));
    assert.equal(out, '{"direct":true}');
    assert.deepEqual(seen, [], 'the proxy was never asked');
    // Control: under the same settings Node's global agent DOES use the proxy
    // (Node 24+, where NODE_USE_ENV_PROXY exists), so the check above means
    // something.
    if (Number(process.versions.node.split('.')[0]) >= 24) {
        await new Promise(resolve => execFile(process.execPath, ['-e', "require('https').get('https://photos.example.org/x', () => {}).on('error', () => process.exit(0))"], {
            env: { PATH: process.env.PATH, HTTPS_PROXY: proxyUrl, NODE_USE_ENV_PROXY: '1', NO_PROXY: '' }, timeout: 10_000,
        }, resolve));
        assert.deepEqual(seen, ['CONNECT photos.example.org:443'], 'the global agent would have gone through the proxy');
    }
    proxy.close();
});

test('deny list is required, and this host\'s own global ranges are always added', () => {
    const { denyConfig, ownRanges } = ext;
    const interfaces = {
        lo: [{ address: '127.0.0.1', internal: true }, { address: '::1', internal: true }],
        eth0: [
            { address: '192.168.0.104', internal: false },
            { address: '2a02:1812:1422:9800:be24:11ff:fe12:3456', internal: false },
            { address: 'fd00::104', internal: false },
            { address: 'fe80::be24:11ff:fe12:3456', internal: false },
        ],
        tailscale0: [{ address: '100.101.102.103', internal: false }, { address: 'fd7a:115c:a1e0::1', internal: false }],
        wan: [{ address: '81.82.83.84', internal: false }],
    };
    assert.deepEqual(ownRanges(interfaces), ['2a02:1812:1422:9800::/64', '81.82.83.84/32'], 'only global addresses, IPv6 as /64');
    assert.deepEqual(ownRanges({}), []);
    // Unset or empty: off, with a reason.
    for (const env of [{}, { IMMICH_EXTERNAL_DENY: '' }, { IMMICH_EXTERNAL_DENY: '  ' }]) {
        assert.match(denyConfig(env, interfaces).problem, /IMMICH_EXTERNAL_DENY is not set/);
    }
    assert.match(denyConfig({ IMMICH_EXTERNAL_DENY: '1.2.3.4,::ffff:5.6.7.8' }, interfaces).problem, /as IPv4/);
    // Set: its ranges plus the host's own; a renumbered prefix is still covered.
    const cfg = denyConfig({ IMMICH_EXTERNAL_DENY: '2a02:1812:1422:9800::/64,203.0.113.7' }, {
        eth0: [{ address: '2a02:1812:9999:1200::104', internal: false }],
    });
    assert.equal(cfg.problem, null);
    assert.deepEqual(cfg.own, ['2a02:1812:9999:1200::/64']);
    assert.match(ext.deniedBy('2a02:1812:9999:1200::1:2', cfg.nets), /denied/);
    assert.match(ext.deniedBy('2a02:1812:1422:9800::5', cfg.nets), /denied/);
    assert.equal(ext.deniedBy('2a02:1812:9999:1201::1', cfg.nets), null);
});

// ── Videos: stream() (2026-12-13) ──

const VID = '/api/assets/00000000-0000-4000-8000-000000000022/video/playback';
const readAll = async body => { const parts = []; for await (const c of body) parts.push(c); return Buffer.concat(parts); };
const closed = body => require('node:stream/promises').finished(body).catch(() => {});
const waitFor = async (cond, ms = 3000) => { const t = Date.now(); while (!cond()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 20)); } };

test('stream: a strict Range is passed on, the 206 comes back with the safe headers only', async () => {
    const seen = [];
    handler = (req, res) => {
        seen.push({ url: req.url, range: req.headers.range, accept: req.headers.accept });
        res.writeHead(206, {
            'content-type': 'video/QuickTime', 'content-length': '3', 'content-range': 'bytes 1-3/10', 'accept-ranges': 'bytes',
            etag: '"abc"', 'last-modified': 'Sat, 12 Dec 2026 10:00:00 GMT', 'set-cookie': 'x=1', 'content-disposition': 'attachment', 'x-evil': 'y',
            'content-security-policy': "default-src *",
        });
        res.end('abc');
    };
    const c = localClient();
    const r = await c.stream(ORIGIN, VID, { key: 'K' }, { range: 'bytes=1-3', owner: 'ann' });
    assert.equal(r.status, 206);
    assert.deepEqual(r.headers, { 'content-type': 'video/quicktime', 'content-length': '3', 'content-range': 'bytes 1-3/10', 'accept-ranges': 'bytes', etag: '"abc"', 'last-modified': 'Sat, 12 Dec 2026 10:00:00 GMT' });
    assert.equal(String(await readAll(r.body)), 'abc');
    await waitFor(() => c._state().streams === 0);
    assert.deepEqual(seen[0], { url: `${VID}?key=K`, range: 'bytes=1-3', accept: 'video/*' });
    // Anything but one plain byte range is not passed on.
    for (const range of ['bytes=0-1,5-6', 'bytes=0-1\r\nx: y', 'items=0-1', 'bytes = 0-1', 'bytes=0-1 ']) {
        const s = await c.stream(ORIGIN, VID, {}, { range, owner: 'ann' });
        await readAll(s.body);
        assert.equal(seen.at(-1).range, undefined, JSON.stringify(range));
    }
    // Only the video path template, with a UUID, and only with an owner.
    hits.length = 0;
    for (const p of ['/api/assets/x/video/playback', '/api/assets/00000000-0000-4000-8000-000000000022/thumbnail', '/api/shared-links/me',
        '/api/assets/00000000-0000-4000-8000-000000000022/original']) {
        await rejectsWith(c.stream(ORIGIN, p, {}, { owner: 'ann' }), 404, /path refused/);
    }
    await rejectsWith(c.stream(ORIGIN, VID, {}, {}), 404, /owner/);
    assert.equal(hits.length, 0);
    c.close();
});

test('stream: only video/*; redirects, errors and encodings refused; a 416 is passed on', async () => {
    const c = localClient();
    for (const type of ['text/html', 'image/jpeg', 'application/octet-stream', 'image/svg+xml', 'video', '']) {
        handler = (req, res) => { res.writeHead(200, type ? { 'content-type': type } : {}); res.end('<script>alert(1)</script>'); };
        await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 502, /content-type/);
    }
    const target = [];
    const other = https.createServer(certs.certs['photos.example.org'], (req, res) => { target.push(req.url); res.writeHead(200, { 'content-type': 'video/mp4' }); res.end('x'); });
    await new Promise(r => other.listen(0, '127.0.0.1', r));
    handler = (req, res) => { res.writeHead(302, { location: `https://photos.example.org:${other.address().port}${VID}`, 'content-type': 'video/mp4' }); res.end(); };
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 502, /redirect/);
    assert.equal(target.length, 0, 'the redirect target was never asked');
    other.closeAllConnections();
    await new Promise(r => other.close(r));
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'video/mp4', 'content-encoding': 'gzip' }); res.end('x'); };
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 502, /content-encoding/);
    handler = (req, res) => { res.writeHead(204, { 'content-type': 'video/mp4' }); res.end(); };
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 502, /status 204/);
    handler = (req, res) => { res.writeHead(416, { 'content-range': 'bytes */4' }); res.end(); };
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann', range: 'bytes=9-' }), 416);
    handler = (req, res) => { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); };
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 410);
    assert.equal(c._state().streams, 0);
    c.close();
});

// A server whose videos never finish: headers and a first chunk, then
// nothing. `closed` counts requests whose connection was closed.
function hangingVideos() {
    const state = { open: 0, closed: 0 };
    handler = (req, res) => {
        state.open++;
        req.on('close', () => { state.open--; state.closed++; });
        res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 0-999999/1000000' });
        res.write(Buffer.alloc(100));
    };
    return state;
}

test('stream: per-owner, per-server and total caps answer 429; a closed viewer frees its slot and closes the upstream', async () => {
    const state = hangingVideos();
    const c = localClient({ limits: { streams: 4, streamsPerOrigin: 3, streamsPerOwner: 2 } });
    const a1 = await c.stream(ORIGIN, VID, {}, { owner: 'ann' });
    const a2 = await c.stream(ORIGIN, VID, {}, { owner: 'ann' });
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 429, /too many videos at once/);
    const b1 = await c.stream(ORIGIN, VID, {}, { owner: 'bob' });
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'bob' }), 429, /right now/, 'one server: 3 at most');
    const o1 = await c.stream('https://other.example.org', VID, {}, { owner: 'cas' }).catch(e => e); // another server: its own count
    assert.ok(o1 instanceof FetchError && o1.status === 502, 'not a 429 (the certificate is for photos.example.org)');
    assert.equal(c._state().streams, 3);
    assert.equal(c._state().active, 0, 'streams do not take the thumbnails\' slots');
    // Thumbnails still go through while the stream slots are full.
    const saved = handler;
    handler = (req, res) => (req.url.includes('thumbnail') ? (res.writeHead(200, { 'content-type': 'image/jpeg' }), res.end('j')) : saved(req, res));
    assert.equal((await c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 100 })).status, 200);
    handler = saved;
    // The viewer leaves: the upstream request is closed, the slot is free.
    assert.equal(state.closed, 0);
    a1.body.destroy();
    await waitFor(() => state.closed === 1);
    assert.equal(c._state().streams, 2);
    const a3 = await c.stream(ORIGIN, VID, {}, { owner: 'ann' });
    for (const s of [a2, b1, a3]) s.body.destroy();
    await waitFor(() => state.closed === 4 && c._state().streams === 0);
    c.close();
});

test('stream: a stall, the byte cap and the deadline cut it; none of it (nor a viewer leaving) opens the breaker', async () => {
    const state = hangingVideos();
    const c = localClient({ limits: { streamIdleMs: 300, streamMaxMs: 5000, breakerFailures: 1 } });
    let t = Date.now();
    const s = await c.stream(ORIGIN, VID, {}, { owner: 'ann' });
    s.body.resume();
    await closed(s.body);
    assert.ok(Date.now() - t < 2000, `stalled stream cut after ${Date.now() - t} ms`);
    await waitFor(() => state.closed === 1 && c._state().streams === 0);
    // A viewer that leaves, ten times: still not the server's fault.
    for (let i = 0; i < 10; i++) { const v = await c.stream(ORIGIN, VID, {}, { owner: 'ann' }); v.body.destroy(); }
    // Bytes: cut past the cap.
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': '5000' }); res.end(Buffer.alloc(5000)); };
    const big = await c.stream(ORIGIN, VID, {}, { owner: 'ann', maxBytes: 1000 });
    let got = 0;
    big.body.on('data', d => { got += d.length; });
    await closed(big.body);
    assert.ok(got <= 1000 + 65536 && got < 5000, `${got} bytes passed on`);
    // A dripping server: cut at the overall deadline, even though it never stalls.
    const d = localClient({ limits: { streamIdleMs: 1000, streamMaxMs: 600, breakerFailures: 1 } });
    handler = (req, res) => { res.writeHead(200, { 'content-type': 'video/mp4' }); const i = setInterval(() => res.write('x'), 50); req.on('close', () => clearInterval(i)); };
    t = Date.now();
    const drip = await d.stream(ORIGIN, VID, {}, { owner: 'ann' });
    drip.body.resume();
    await closed(drip.body);
    assert.ok(Date.now() - t < 1500, `cut after ${Date.now() - t} ms`);
    // A failing video (500) is not counted either: thumbnails carry on.
    handler = (req, res) => (req.url.includes('thumbnail') ? (res.writeHead(200, { 'content-type': 'image/jpeg' }), res.end('j')) : (res.writeHead(500), res.end()));
    for (let i = 0; i < 3; i++) await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 502, /status 500/);
    assert.equal(c._state().breakers.size, 0, 'no breaker entry from streams');
    assert.equal((await c.get(ORIGIN, '/api/assets/x/thumbnail', {}, { kind: 'image', maxBytes: 100 })).status, 200);
    // But an open breaker (from the server's photos) stops streams too.
    handler = (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); };
    await rejectsWith(c.get(ORIGIN, '/api/x', {}), 502);
    hits.length = 0;
    await rejectsWith(c.stream(ORIGIN, VID, {}, { owner: 'ann' }), 503, /tries again/);
    assert.equal(hits.length, 0);
    assert.equal(c._state().streams, 0);
    c.close(); d.close();
    server.closeAllConnections();
});
