// Requests to Immich servers that are NOT Jonas's own (2026-12-03): a friend's
// public Immich, whose shared-album link a trip member pasted. The URL comes
// from a user, so every request here is a potential SSRF: the API host (CT104)
// can reach the whole LAN, the router, pve and the tailnet, and nothing but
// this module stands between a pasted link and those. Jonas's own Immich never
// comes through here (tripPhotos.js reaches it over the LAN, as before).
//
// The rules, in the order a request meets them:
//
// 1. The link (parseExternalLink): https, no port other than the default 443,
//    no user:password@, a real DNS name (never an IP literal in any notation;
//    WHATWG URL parsing already turns 0x7f.1, 2130706433, 0177.0.0.1 into
//    dotted IPv4, and those are refused), at least two labels, not a
//    special-use name (.local, .internal, .localhost, ...), and the path of a
//    shared link (/share/<key> or /s/<slug>). Only the origin
//    `https://<hostname>` that this module builds is ever stored and used.
// 2. The path (get): only `/api/...` paths that tripPhotos.js builds from fixed
//    templates and validated UUIDs; anything else is refused before any
//    network activity. The key/slug and other values go in the query string,
//    encoded by URLSearchParams.
// 3. The address (guardedLookup): the hostname is resolved by this module,
//    inside the socket's own `lookup` hook, and EVERY address it resolves to
//    must be global unicast (addressProblem: an allowlist, 2000::/3 for IPv6,
//    and the IANA special-purpose registry subtracted from IPv4 and from
//    2000::/3), and not in IMMICH_EXTERNAL_DENY (Jonas's own global ranges:
//    the home IPv6 prefix, the router's WAN address; required, or other
//    servers stay off) nor in this host's own global /64s. If any one fails, the
//    whole request is refused. The socket
//    then connects to exactly the addresses that were checked: there is no
//    second DNS lookup between checking and connecting, so DNS rebinding
//    (public answer at check time, 127.0.0.1 at connect time) has no window.
//    TLS still uses the hostname for SNI and certificate verification.
// 4. The response: redirects are never followed (a 3xx is an error), a fixed
//    timeout for connecting and an overall deadline, content-encoding must be
//    identity (no decompression bombs), content-type must be JSON for API
//    calls and a raster image type for thumbnails (never SVG: it would be
//    served from Splitty's origin), and the body is capped in bytes.
// 5. Load: at most LIMITS.global requests at once in total and
//    LIMITS.perOrigin per server (the rest queue briefly, then fail), and a
//    per-server circuit breaker: after LIMITS.breakerFailures failures in a
//    row a server is left alone for LIMITS.breakerOpenMs (a request only
//    counts as a success once its whole body has arrived).
// 6. Ending: every request gives its slot back exactly once, by its own
//    deadline timers if Node reports nothing (see get()). No keep-alive, no
//    proxy (see createClient).
//
// Videos (stream(), 2026-12-13): the same request, lookup and checks, for one
// path template only (/api/assets/<uuid>/video/playback), streamed instead of
// read whole. Only trip MEMBERS get them (tripPhotos.js; follow-link viewers
// still see stills), and they have limits of their own (LIMITS.streams*): their
// own slots (a stream never takes a thumbnail's), refused with 429 when full
// instead of queued, a stall timeout, an overall deadline and a byte cap per
// answer (past it the connection is cut; the player asks again with a Range).
// They respect the breaker (no stream to a server left alone) but never feed
// it: a single broken video, a viewer leaving or a slow home upload mid-film
// must not shut a server's thumbnails off for minutes.

const dns = require('node:dns');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');

class FetchError extends Error {
    // `status`: what Splitty's API answers. `breaker`: counts as the server
    // misbehaving (not: the link was revoked, or the photo is not there).
    constructor(message, status = 502, { breaker = true, reason } = {}) {
        super(message);
        this.status = status;
        this.breaker = breaker;
        this.reason = reason || message; // for the log; never holds the key
    }
}

// ── Addresses ──

// Strict dotted-quad IPv4 (what a resolver returns) to a 32-bit number, or null.
function parseIPv4(s) {
    if (typeof s !== 'string') return null;
    const parts = s.split('.');
    if (parts.length !== 4) return null;
    let v = 0;
    for (const p of parts) {
        if (!/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255) return null;
        v = v * 256 + Number(p);
    }
    return v;
}

// IPv6 (any valid textual form, including an IPv4 tail) to a 128-bit BigInt,
// or null. Zone ids (fe80::1%eth0) are refused.
function parseIPv6(s) {
    if (typeof s !== 'string' || s.includes('%') || !net.isIPv6(s)) return null;
    const lastColon = s.lastIndexOf(':');
    const tail = s.slice(lastColon + 1);
    if (tail.includes('.')) {
        const v4 = parseIPv4(tail);
        if (v4 === null) return null;
        s = `${s.slice(0, lastColon + 1)}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const groups = h => (h === '' ? [] : h.split(':'));
    const head = groups(halves[0]);
    const rest = halves.length === 2 ? groups(halves[1]) : [];
    const missing = 8 - head.length - rest.length;
    if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
    let v = 0n;
    for (const g of [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest]) {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
        v = (v << 16n) | BigInt(parseInt(g, 16));
    }
    return v;
}

const v4Net = ([cidr, why]) => {
    const [a, len] = cidr.split('/');
    const bits = Number(len);
    const size = 2 ** (32 - bits);
    return { start: Math.floor(parseIPv4(a) / size) * size, size, why };
};
const v6Net = ([cidr, why]) => {
    const [a, len] = cidr.split('/');
    const host = 128n - BigInt(len);
    return { base: (parseIPv6(a) >> host) << host, host, why };
};
const inV4 = (ip, n) => ip >= n.start && ip < n.start + n.size;
const inV6 = (ip, n) => (ip >> n.host) << n.host === n.base;

// IPv4: everything is allowed EXCEPT the IANA special-purpose registry
// (RFC 6890 and updates), multicast and the reserved class E. That is the
// complement of "global unicast" for IPv4, which has no single prefix.
const V4_NOT_GLOBAL = [
    ['0.0.0.0/8', '"this network"'],
    ['10.0.0.0/8', 'private'],
    ['100.64.0.0/10', 'shared address space (CGNAT, Tailscale)'],
    ['127.0.0.0/8', 'loopback'],
    ['169.254.0.0/16', 'link-local'],
    ['172.16.0.0/12', 'private'],
    ['192.0.0.0/24', 'IETF protocol assignments'],
    ['192.0.2.0/24', 'documentation'],
    ['192.31.196.0/24', 'AS112'],
    ['192.52.193.0/24', 'AMT'],
    ['192.88.99.0/24', '6to4 relay anycast'],
    ['192.168.0.0/16', 'private'],
    ['192.175.48.0/24', 'AS112'],
    ['198.18.0.0/15', 'benchmarking'],
    ['198.51.100.0/24', 'documentation'],
    ['203.0.113.0/24', 'documentation'],
    ['224.0.0.0/4', 'multicast'],
    ['240.0.0.0/4', 'reserved / broadcast'],
].map(v4Net);

// IPv6: ONLY 2000::/3 (global unicast) is allowed, minus the special-purpose
// blocks inside it. Everything outside 2000::/3 is refused, whatever it is:
// ::1, ::, IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) forms,
// NAT64 (64:ff9b::/96, 64:ff9b:1::/48), discard (100::/64), ULA (fc00::/7),
// link-local (fe80::/10), site-local (fec0::/10), multicast (ff00::/8). The
// list below only names them for the log.
const V6_GLOBAL = v6Net(['2000::/3', 'global unicast']);
const V6_NOT_GLOBAL_INSIDE = [
    ['2001::/23', 'IETF protocol assignments (Teredo, ORCHID, benchmarking, ...)'],
    ['2001:db8::/32', 'documentation'],
    ['2002::/16', '6to4 (embeds an IPv4 address)'],
    ['2620:4f:8000::/48', 'AS112'],
    ['3fff::/20', 'documentation'],
].map(v6Net);
const V6_NAMED = [
    ['::/128', 'unspecified'],
    ['::1/128', 'loopback'],
    ['::ffff:0:0/96', 'IPv4-mapped'],
    ['::/96', 'IPv4-compatible'],
    ['64:ff9b::/96', 'NAT64'],
    ['64:ff9b:1::/48', 'local NAT64'],
    ['100::/64', 'discard'],
    ['fc00::/7', 'unique local (ULA)'],
    ['fe80::/10', 'link-local'],
    ['fec0::/10', 'site-local'],
    ['ff00::/8', 'multicast'],
].map(v6Net);

// Why `address` is not a public internet address, or null when it is.
function addressProblem(address) {
    const v4 = parseIPv4(address);
    if (v4 !== null) {
        const hit = V4_NOT_GLOBAL.find(n => inV4(v4, n));
        return hit ? hit.why : null;
    }
    const v6 = parseIPv6(address);
    if (v6 === null) return 'not an IP address';
    if (!inV6(v6, V6_GLOBAL)) return V6_NAMED.find(n => inV6(v6, n))?.why || 'not global unicast';
    const hit = V6_NOT_GLOBAL_INSIDE.find(n => inV6(v6, n));
    return hit ? hit.why : null;
}

// ── Extra ranges to refuse (IMMICH_EXTERNAL_DENY) ──
//
// Some addresses are global unicast and still Jonas's own: the home IPv6
// prefix (every LAN host has a global address in it) and the router's public
// IPv4 (hairpin NAT back into the LAN). The classifier above cannot know
// them, so they are configured: IMMICH_EXTERNAL_DENY, a comma-separated list
// of addresses or CIDRs, e.g. "2a02:1812:1422:9800::/64,203.0.113.7".
// Parsed strictly: one malformed entry and the whole feature stays off
// (configProblem), rather than running with a hole in it.
function parseDenyList(text) {
    const nets = [];
    if (text === undefined || String(text).trim() === '') return nets;
    for (const raw of String(text).split(',')) {
        const entry = raw.trim();
        const m = /^([0-9a-fA-F:.]+)(?:\/(\d{1,3}))?$/.exec(entry);
        if (!m) throw new Error(`not an address or CIDR: "${entry}"`);
        const v4 = parseIPv4(m[1]);
        const v6 = v4 === null ? parseIPv6(m[1]) : null;
        if (v4 === null && v6 === null) throw new Error(`not an IP address: "${entry}"`);
        // IPv4 written as IPv6 (::ffff:a.b.c.d) would only ever match IPv6
        // answers of that form (refused anyway), not the IPv4 meant: refuse.
        if (v6 !== null && m[1].includes('.')) throw new Error(`write IPv4 addresses as IPv4: "${entry}"`);
        const max = v4 !== null ? 32 : 128;
        const len = m[2] === undefined ? max : Number(m[2]);
        if (!(len >= 1 && len <= max)) throw new Error(`prefix length out of range: "${entry}"`);
        nets.push(v4 !== null ? { family: 4, ...v4Net([`${m[1]}/${len}`, `denied (${entry})`]) } : { family: 6, ...v6Net([`${m[1]}/${len}`, `denied (${entry})`]) });
    }
    return nets;
}
// Why `address` is in one of the denied ranges, or null.
function deniedBy(address, nets) {
    if (!nets.length) return null;
    const v4 = parseIPv4(address);
    if (v4 !== null) return nets.find(n => n.family === 4 && inV4(v4, n))?.why || null;
    const v6 = parseIPv6(address);
    if (v6 === null) return 'not an IP address';
    return nets.find(n => n.family === 6 && inV6(v6, n))?.why || null;
}
// This host's own global addresses, as ranges to refuse: the /64 of every
// global IPv6 address (the home prefix; it follows a renumbering on the next
// start, even before IMMICH_EXTERNAL_DENY is updated) and every global IPv4
// address itself. `interfaces` as os.networkInterfaces() gives it.
function ownRanges(interfaces) {
    const cidrs = new Set();
    for (const list of Object.values(interfaces || {})) {
        for (const a of list || []) {
            if (a.internal || addressProblem(a.address)) continue; // only global ones
            if (net.isIPv4(a.address)) cidrs.add(`${a.address}/32`);
            else {
                const v = parseIPv6(a.address);
                const prefix = (v >> 64n) << 64n;
                const groups = [];
                for (let i = 7; i >= 4; i--) groups.push(((prefix >> BigInt(i * 16)) & 0xffffn).toString(16));
                cidrs.add(`${groups.join(':')}::/64`);
            }
        }
    }
    return [...cidrs];
}

// The ranges to refuse, and why the feature must stay off (or null):
// IMMICH_EXTERNAL_DENY is REQUIRED (non-empty, well-formed) before other
// servers can be switched on; this host's own ranges are added to it.
function denyConfig(env = process.env, interfaces = os.networkInterfaces()) {
    const text = env.IMMICH_EXTERNAL_DENY;
    if (text === undefined || String(text).trim() === '') {
        return { nets: [], own: [], problem: 'IMMICH_EXTERNAL_DENY is not set (list the home IPv6 prefix and the WAN IPv4 address)' };
    }
    let nets;
    try { nets = parseDenyList(text); } catch (err) { return { nets: [], own: [], problem: `IMMICH_EXTERNAL_DENY: ${err.message}` }; }
    const own = ownRanges(interfaces);
    return { nets: [...nets, ...parseDenyList(own.join(','))], own, problem: null };
}
const DENY_CONFIG = (() => {
    try { return denyConfig(); } catch (err) { return { nets: [], own: [], problem: `deny list: ${err.message}` }; }
})();
const DENY = DENY_CONFIG.nets;
if (process.env.IMMICH_EXTERNAL === 'on') {
    if (DENY_CONFIG.problem) console.error(`[photos] ${DENY_CONFIG.problem}; albums from other Immich servers stay OFF until it is fixed`);
    else console.log(`[photos] other Immich servers on; also refusing this host's own ranges: ${DENY_CONFIG.own.join(', ') || 'none found'}`);
}
// Why other servers must stay off whatever the switch says, or null.
const configProblem = () => DENY_CONFIG.problem;

// ── Links and hostnames ──

// Top-level names, and names under them, that are never on the public
// internet (RFC 6761, 6762, 7686, 8375, 9476, and common private ones). The
// address check would refuse them anyway; this gives a clear message first.
const SPECIAL_SUFFIXES = ['localhost', 'local', 'localdomain', 'internal', 'intranet', 'private', 'lan', 'home', 'corp',
    'test', 'invalid', 'example', 'onion', 'alt', 'arpa'];
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

// Why `hostname` (lowercase, as WHATWG URL gives it) is not usable, or null.
function hostnameProblem(hostname) {
    if (typeof hostname !== 'string' || !hostname) return 'no hostname';
    if (hostname.length > 253) return 'hostname too long';
    if (hostname.startsWith('[') || net.isIP(hostname)) return 'an IP address, not a name';
    if (hostname.endsWith('.')) return 'trailing dot';
    const labels = hostname.split('.');
    if (labels.length < 2) return 'not a full domain name';
    if (!labels.every(l => LABEL.test(l))) return 'not a valid domain name';
    const tld = labels[labels.length - 1];
    if (!TLD.test(tld)) return 'an IP address, not a name'; // a numeric last label is an IPv4 in WHATWG's eyes
    if (SPECIAL_SUFFIXES.includes(tld) || hostname.endsWith('.home.arpa')) return 'a local-only name';
    return null;
}

// A shared-album link to another Immich server:
// { origin: 'https://host', hostname, shareKey | shareSlug }, or a FetchError
// (status 400) saying what is wrong with it.
const SHARE_PATH = /^\/(share|s)\/([A-Za-z0-9_-]{1,200})\/?$/;
function parseExternalLink(input) {
    const text = String(input ?? '').trim();
    const bad = msg => new FetchError(msg, 400, { breaker: false });
    if (text.length > 2048) throw bad('That link is too long.');
    let url;
    try { url = new URL(text); } catch { throw bad('That is not a link.'); }
    if (url.protocol !== 'https:') throw bad('Only https links work for other Immich servers.');
    if (url.username || url.password) throw bad('That link has a user name or password in it; paste the plain shared link.');
    if (url.port !== '') throw bad('Only Immich servers on the standard https port (443) work.');
    const problem = hostnameProblem(url.hostname);
    if (problem) throw bad(`That server can not be used (${problem}).`);
    const m = url.pathname.match(SHARE_PATH);
    if (!m) throw bad('That is not a shared album link. In Immich: open the album › Share › Create link, and paste that.');
    const origin = `https://${url.hostname}`;
    return { origin, hostname: url.hostname, ...(m[1] === 'share' ? { shareKey: m[2] } : { shareSlug: m[2] }) };
}

// The hostname of a stored origin, re-checked on every use (the database is
// not trusted to hold only what parseExternalLink allowed), or a FetchError.
function hostnameOfOrigin(origin) {
    const m = /^https:\/\/([a-z0-9.-]{1,253})$/.exec(String(origin || ''));
    if (!m || hostnameProblem(m[1])) throw new FetchError('This album\'s server address is not usable.', 502, { breaker: false });
    return m[1];
}

// ── Test hatch ──
//
// The API tests (api/tests/photos.test.js) need a fake "other Immich" on
// 127.0.0.1, which the address check (rightly) refuses. This lets exactly one
// hostname resolve to 127.0.0.1 on one port, and ONLY when the API runs under
// the test harness: NODE_ENV=test AND NEO4J_URI is the tests' own database
// (bolt://127.0.0.1:7697, which exists only on CT116 and which
// tests/helpers.js refuses to use for anything else). Production has neither,
// so there the variable is ignored (and a warning logged if it is set). Only
// the address and port change: https, certificate verification (the tests
// trust their own CA through NODE_EXTRA_CA_CERTS), redirect refusal, caps and
// limits all run as in production.
const TEST_NEO4J_URI = 'bolt://127.0.0.1:7697';
function testHatch(env = process.env) {
    const spec = env.SPLITTY_TEST_IMMICH_HOST;
    if (!spec) return null;
    if (env.NODE_ENV !== 'test' || env.NEO4J_URI !== TEST_NEO4J_URI) return null;
    const m = /^([a-z0-9.-]{1,253})=127\.0\.0\.1:([1-9]\d{3,4})$/.exec(spec);
    if (!m || hostnameProblem(m[1]) || Number(m[2]) > 65535) return null;
    return { hostname: m[1], port: Number(m[2]) };
}
const HATCH = testHatch();
if (HATCH) console.warn(`[photos] TEST HATCH: ${HATCH.hostname} goes to 127.0.0.1:${HATCH.port} (tests only)`);
else if (process.env.SPLITTY_TEST_IMMICH_HOST) console.warn('[photos] SPLITTY_TEST_IMMICH_HOST is set but ignored (not the test harness)');

// ── Resolving and pinning ──

// Every address the name has. The trailing dot makes it absolute, so the
// resolver's search domains (resolv.conf) are never appended to it.
const systemResolve = hostname => dns.promises.lookup(`${hostname}.`, { all: true, verbatim: true });

// A `lookup` for net/tls.connect: resolves, refuses unless EVERY address is
// public, and hands the socket exactly the checked addresses. Being the
// socket's own lookup is what pins it: nothing resolves the name again.
function guardedLookup({ resolve = systemResolve, classify = addressProblem, deny = DENY, hatch = HATCH } = {}) {
    return function lookup(hostname, options, callback) {
        if (typeof options === 'function') { callback = options; options = {}; }
        const refuse = reason => callback(new FetchError('That server can not be used: it is not on the public internet.', 502, { reason }));
        if (hatch && hostname === hatch.hostname) {
            const one = { address: '127.0.0.1', family: 4 };
            return process.nextTick(() => (options.all ? callback(null, [one]) : callback(null, one.address, one.family)));
        }
        const problem = hostnameProblem(hostname);
        if (problem) return process.nextTick(refuse, `hostname: ${problem}`);
        Promise.resolve().then(() => resolve(hostname)).then(answers => {
            // Decide first, call back once, outside any try (a throwing
            // callback must not be mistaken for a lookup failure).
            let list, why = null;
            try {
                list = (Array.isArray(answers) ? answers : []).map(a => ({ address: String(a?.address ?? ''), family: net.isIP(String(a?.address ?? '')) }));
                if (!list.length) why = 'no address';
                for (const a of list) {
                    if (why) break;
                    const p = a.family ? classify(a.address) || deniedBy(a.address, deny) : 'not an IP address';
                    if (p) why = `${a.address} is ${p}`;
                }
            } catch {
                why = 'address check failed';
            }
            if (why) return refuse(why);
            if (options.all) callback(null, list);
            else callback(null, list[0].address, list[0].family);
        }, err => callback(new FetchError('That server could not be found.', 502, { reason: `DNS: ${err?.code || 'failed'}` })));
    };
}

// ── Load limits ──

const LIMITS = {
    global: 8,              // requests to other servers at once, in total
    perOrigin: 3,           // ... to one server
    queueMs: 15_000,        // how long a request may wait for a slot
    maxQueue: 200,          // waiting requests in total, beyond that: 503
    connectMs: 5_000,       // TCP + TLS
    headersMs: 10_000,      // from the start until the response headers
    bodyMs: 30_000,         // from the start until the whole body
    breakerFailures: 5,     // failures in a row that open the breaker
    breakerOpenMs: 5 * 60_000,
    // Videos (stream): slots of their own, never queued (429 when full).
    streams: 6,             // streams at once, in total
    streamsPerOrigin: 4,    // ... from one server (a home upload is the limit)
    streamsPerOwner: 3,     // ... for one user (a player overlaps two Range requests when seeking)
    streamIdleMs: 30_000,   // no byte moved for this long (server stalled, or the viewer stopped reading): cut
    streamMaxMs: 15 * 60_000, // one answer, start to end; the player resumes with a Range
    streamBytes: 1024 ** 3, // bytes per answer (1 GiB); past it cut, the player resumes with a Range
};

// Content types a thumbnail may have. Never image/svg+xml (scripts) or
// anything the browser would render as a document.
const IMAGE_TYPES = ['image/jpeg', 'image/webp', 'image/png', 'image/avif', 'image/gif'];
const JSON_TYPE = /^application\/json(\s*;.*)?$/i;
const VIDEO_TYPE = /^video\/[a-z0-9][a-z0-9.+-]{0,63}$/;
const API_PATH = /^\/api(\/[A-Za-z0-9-]{1,64}){1,4}$/;
// The one path a stream may ask for.
const VIDEO_PATH = /^\/api\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/video\/playback$/i;
// The Range forms passed on (as for Jonas's own Immich): one plain byte range.
const RANGE = /^bytes=\d{0,15}-\d{0,15}$/;

// The headers of a video answer that are passed on to the browser, each in
// its expected form only (anything else is left out).
const VIDEO_HEADERS = {
    'content-type': v => VIDEO_TYPE.test(v),
    'content-length': v => /^\d{1,15}$/.test(v),
    'content-range': v => /^bytes (\d{1,15}-\d{1,15}|\*)\/(\d{1,15}|\*)$/.test(v),
    'accept-ranges': v => v === 'bytes' || v === 'none',
    'last-modified': v => /^[A-Za-z0-9 ,:]{1,40}$/.test(v),
    etag: v => /^(W\/)?"[\x21\x23-\x7e]{0,128}"$/.test(v),
};
function videoHeaders(headers) {
    const out = {};
    for (const [name, ok] of Object.entries(VIDEO_HEADERS)) {
        const v = typeof headers[name] === 'string' ? headers[name].trim() : '';
        if (v && ok(name === 'content-type' ? v.toLowerCase() : v)) out[name] = name === 'content-type' ? v.toLowerCase() : v;
    }
    return out;
}

// A client with its own limits and breaker. The module's default one is what
// tripPhotos.js uses; the tests make their own, pointed at a local server.
//   resolve/classify/ca/port: for the tests (classify is how a test lets its
//   local server count as "public"; production uses the defaults).
//   deny: extra address ranges to refuse (IMMICH_EXTERNAL_DENY by default).
//
// Connections are never reused (keepAlive off): every request gets its own
// socket, resolved and checked by its own lookup, and closed afterwards. A
// pool of idle sockets would count against the agent's limits and stall
// requests to new servers; a TLS handshake per photo is the price, bounded
// by the concurrency limits. This agent is created here, without
// `proxyEnv`, so HTTPS_PROXY / NODE_USE_ENV_PROXY never route it through a
// proxy (a proxy would resolve the name itself, past the address check).
function createClient({ resolve, classify, deny = DENY, ca, port = 443, limits = LIMITS, hatch = HATCH, log = console } = {}) {
    const lookup = guardedLookup({ resolve, classify, deny, hatch });
    const agent = new https.Agent({ keepAlive: false, maxSockets: limits.perOrigin });
    // Streams have their own (same settings): sockets held by videos must
    // never make a thumbnail wait in the agent's queue.
    const streamAgent = new https.Agent({ keepAlive: false, maxSockets: limits.streamsPerOrigin });

    // Slots: global and per origin, with a bounded queue.
    let active = 0;
    const perOrigin = new Map();
    const queue = [];
    const free = origin => active < limits.global && (perOrigin.get(origin) || 0) < limits.perOrigin;
    const take = origin => { active++; perOrigin.set(origin, (perOrigin.get(origin) || 0) + 1); };
    const giveBack = origin => {
        active--;
        const n = perOrigin.get(origin) - 1;
        if (n) perOrigin.set(origin, n); else perOrigin.delete(origin);
        for (let i = 0; i < queue.length; i++) {
            if (free(queue[i].origin)) {
                const w = queue.splice(i, 1)[0];
                clearTimeout(w.timer);
                take(w.origin);
                w.resolve();
                break;
            }
        }
    };
    const busy = () => new FetchError('Too many photos are being fetched; try again in a moment.', 503, { breaker: false });
    const acquire = origin => {
        if (free(origin)) { take(origin); return Promise.resolve(); }
        if (queue.length >= limits.maxQueue) return Promise.reject(busy());
        return new Promise((resolve, reject) => {
            const w = { origin, resolve, timer: null };
            w.timer = setTimeout(() => {
                queue.splice(queue.indexOf(w), 1);
                reject(busy());
            }, limits.queueMs);
            queue.push(w);
        });
    };

    // Stream slots: separate from the ones above, and never queued (a player
    // waiting in a queue is worse than a clear "try again").
    const streams = { active: 0, perOrigin: new Map(), perOwner: new Map() };
    const bump = (map, k, d) => { const n = (map.get(k) || 0) + d; if (n) map.set(k, n); else map.delete(k); };
    const takeStream = (origin, owner) => {
        const full = msg => new FetchError(msg, 429, { breaker: false, reason: 'stream slots full' });
        if ((streams.perOwner.get(owner) || 0) >= limits.streamsPerOwner) throw full('You are playing too many videos at once; close one and try again.');
        if (streams.active >= limits.streams || (streams.perOrigin.get(origin) || 0) >= limits.streamsPerOrigin) {
            throw full('Too many videos are playing right now; try again in a moment.');
        }
        streams.active++;
        bump(streams.perOrigin, origin, 1);
        bump(streams.perOwner, owner, 1);
    };
    const giveBackStream = (origin, owner) => {
        streams.active--;
        bump(streams.perOrigin, origin, -1);
        bump(streams.perOwner, owner, -1);
    };

    // Circuit breaker per origin. Entries are forgotten once closed and
    // quiet for a while, so the map does not grow with every name tried.
    const breakers = new Map(); // origin -> { failures, openUntil, last }
    let pruned = 0;
    const prune = now => {
        if (now - pruned < 60_000) return;
        pruned = now;
        for (const [o, b] of breakers) if (b.openUntil <= now && now - b.last > limits.breakerOpenMs) breakers.delete(o);
    };
    const breakerOpen = origin => (breakers.get(origin)?.openUntil || 0) > Date.now();
    const succeeded = origin => breakers.delete(origin);
    const failed = (origin, err) => {
        if (!err.breaker) return;
        const now = Date.now();
        prune(now);
        const b = breakers.get(origin) || { failures: 0, openUntil: 0, last: 0 };
        b.failures++;
        b.last = now;
        if (b.failures >= limits.breakerFailures) {
            if (b.openUntil <= now) log.warn(`[photos] ${origin}: ${b.failures} failures in a row, leaving it alone for ${Math.round(limits.breakerOpenMs / 60000)} min`);
            b.openUntil = now + limits.breakerOpenMs;
        }
        breakers.set(origin, b);
    };

    // The checks every response gets before its body is read.
    function checkResponse(res, kind, maxBytes) {
        const s = res.statusCode;
        if (s >= 300 && s < 400) throw new FetchError('That server answered with a redirect, which Splitty does not follow.', 502, { reason: `redirect ${s}` });
        if (s === 401 || s === 403) throw new FetchError('Immich refused the link: it may have been removed, expired, or have a password (not supported).', 410, { breaker: false });
        if (s === 404) throw new FetchError('Not found in Immich.', 404, { breaker: false });
        if (s === 416 && kind === 'video') throw new FetchError('Range not satisfiable.', 416, { breaker: false });
        if (kind === 'video' ? s !== 200 && s !== 206 : s < 200 || s >= 300) throw new FetchError(`That Immich server answered ${s}.`, 502, { reason: `status ${s}` });
        const encoding = String(res.headers['content-encoding'] || 'identity').toLowerCase();
        if (encoding !== 'identity') throw new FetchError('That server sent an unexpected answer.', 502, { reason: `content-encoding ${encoding}` });
        const type = String(res.headers['content-type'] || '').toLowerCase();
        const base = type.split(';')[0].trim();
        if (kind === 'json' ? !JSON_TYPE.test(type) : kind === 'video' ? !VIDEO_TYPE.test(base) : !IMAGE_TYPES.includes(base)) {
            const what = { json: 'That does not look like an Immich server.', image: 'That server sent something that is not a photo.', video: 'That server sent something that is not a video.' };
            throw new FetchError(what[kind], 502, { reason: `content-type ${type || 'none'}` });
        }
        // A video longer than the cap is not refused: it is cut at the cap
        // (below), and the player asks for the rest with a Range.
        const length = res.headers['content-length'];
        if (length !== undefined && (!/^\d{1,15}$/.test(length) || (kind !== 'video' && Number(length) > maxBytes))) {
            throw new FetchError('That server sent too much.', 502, { reason: `content-length ${length}` });
        }
        return base;
    }

    // Any error from the request, as a FetchError (TLS problems named).
    const asFetchError = err => {
        if (err instanceof FetchError) return err;
        const tls = /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO|HOSTNAME|ALTNAME/i.test(`${err?.code} ${err?.message}`);
        return new FetchError(tls ? 'That server\'s https certificate is not valid.' : 'That Immich server could not be reached.', 502, { reason: err?.code || err?.message || 'unknown' });
    };
    const late = reason => new FetchError('That Immich server did not answer in time.', 504, { reason });

    // GET `path` (an /api/... path from a fixed template) on `origin` with the
    // query `params`. kind 'json': the parsed body. kind 'image': a Response
    // holding the whole image (read within its cap), for the photo routes.
    //
    // One request = one slot, given back EXACTLY once (finish), whatever
    // happens: Node does not always say how a request ended (a 101 answer,
    // for one, drops the socket with no event at all). So nothing relies on
    // events alone: the deadline timers end the request themselves, and every
    // event that can end it (error, upgrade, close before an answer, an
    // aborted or oversized body) goes through the
    // same two functions, `fail` and `finish`, which do their work once.
    //
    // kind 'video' (through stream() only): see stream().
    async function get(origin, path, params, { kind = 'json', maxBytes = 4 * 1024 * 1024, range = null, owner = null } = {}) {
        const video = kind === 'video';
        const hostname = hostnameOfOrigin(origin);
        if (!API_PATH.test(path) || (video && !VIDEO_PATH.test(path))) throw new FetchError('Not found', 404, { breaker: false, reason: 'path refused' });
        if (video && (typeof owner !== 'string' || !owner)) throw new FetchError('Not found', 404, { breaker: false, reason: 'stream without an owner' });
        if (breakerOpen(origin)) throw new FetchError('That Immich server is not answering; Splitty tries again in a few minutes.', 503, { breaker: false });
        const pathAndQuery = `${path}?${new URLSearchParams(params)}`;
        if (video) takeStream(origin, owner); else await acquire(origin);

        return new Promise((resolve, reject) => {
            const started = Date.now();
            const timers = new Set();
            const after = (ms, fn) => { const t = setTimeout(fn, Math.max(1, ms)); timers.add(t); return t; };
            let settled = false;   // the promise has been resolved or rejected
            let finished = false;  // the slot is given back, the breaker told
            let req, res, socket, body;

            // outcome: null = the server did its job; a FetchError = it did not
            // (counted by the breaker if err.breaker). Streams never touch the
            // breaker (see the header); their failures are only logged.
            const finish = outcome => {
                if (finished) return;
                finished = true;
                for (const t of timers) clearTimeout(t);
                if (video) giveBackStream(origin, owner); else giveBack(origin);
                if (outcome === null) { if (!video) succeeded(origin); }
                else {
                    if (!video) failed(origin, outcome);
                    if (outcome.breaker) log.warn(`[photos] ${origin}: ${video ? 'video: ' : ''}${outcome.reason}`);
                }
            };
            const fail = err => {
                const e = asFetchError(err);
                if (!settled) { settled = true; reject(e); }
                // Finish first: destroying below emits events synchronously
                // ('aborted', 'close') that call fail again; those must not
                // decide the outcome.
                finish(e);
                res?.destroy();
                req?.destroy();
                socket?.destroy();
                body?.destroy(e);
            };

            // The whole exchange, body included, ends by this deadline. Bodies
            // are read into memory as they come (below), so only the server
            // decides how long that takes. A stream has a longer one, and a
            // stall timeout once its body flows.
            after(video ? limits.streamMaxMs : limits.bodyMs, () => fail(late(res ? 'timeout (body)' : 'timeout (headers)')));
            after(limits.headersMs, () => { if (!res) fail(late('timeout (headers)')); });

            try {
                req = https.request({
                    host: hostname,
                    servername: hostname,       // SNI and certificate check: the name, not the address
                    port: hatch && hostname === hatch.hostname ? hatch.port : port,
                    path: pathAndQuery,
                    method: 'GET',
                    agent: video ? streamAgent : agent,
                    lookup,                     // the ONLY resolution: checked, then connected to
                    ...(ca ? { ca } : {}),
                    rejectUnauthorized: true,
                    minVersion: 'TLSv1.2',
                    maxHeaderSize: 16 * 1024,
                    headers: {
                        accept: { json: 'application/json', image: 'image/*', video: 'video/*' }[kind],
                        'accept-encoding': 'identity',
                        'user-agent': 'Splitty (reads an Immich shared album)',
                        ...(video && typeof range === 'string' && RANGE.test(range) ? { range } : {}),
                    },
                });
            } catch (err) {
                return fail(err);
            }
            req.on('socket', s => {
                socket = s;
                const t = after(limits.connectMs, () => { if (!res) fail(late('timeout (connect)')); });
                s.once('secureConnect', () => { clearTimeout(t); timers.delete(t); });
            });
            req.on('error', err => fail(err));
            // A protocol switch (101) is never what Immich sends here.
            req.on('upgrade', (_res, s) => { s.destroy(); fail(new FetchError('That server sent an unexpected answer.', 502, { reason: 'upgrade (101)' })); });
            // Informational answers (100, 103, ...) are harmless one at a time;
            // a stream of them is a server stalling.
            let informational = 0;
            req.on('information', () => { if (++informational > 5) fail(new FetchError('That server sent an unexpected answer.', 502, { reason: 'too many 1xx answers' })); });
            req.on('close', () => { if (!res) fail(new FetchError('That Immich server could not be reached.', 502, { reason: 'closed before answering' })); });

            req.on('response', r => {
                res = r;
                let type;
                try { type = checkResponse(res, kind, maxBytes); } catch (err) { return fail(err); }
                let ended = false;
                res.on('aborted', () => fail(new FetchError('That Immich server could not be reached.', 502, { reason: 'body aborted' })));
                res.on('error', err => fail(err));
                res.on('close', () => { if (!ended) fail(new FetchError('That Immich server could not be reached.', 502, { reason: 'closed during the body' })); });
                if (video) return passOn(type);

                // The body is read completely, within its byte cap, while the
                // slot is held; the slot is given back as soon as the server
                // has sent all of it. Images too: streaming them on to a
                // browser that reads slowly (or never) would hold the slot,
                // and the server, for as long as the browser liked. Memory
                // stays bounded: at most LIMITS.global bodies of maxBytes.
                const chunks = [];
                let n = 0;
                res.on('data', c => {
                    n += c.length;
                    if (n > maxBytes) return fail(new FetchError('That server sent too much.', 502, { reason: `body over ${maxBytes} bytes` }));
                    chunks.push(c);
                });
                res.on('end', () => {
                    ended = true;
                    if (finished) return;
                    const bytes = Buffer.concat(chunks);
                    let body;
                    if (kind === 'json') {
                        try { body = JSON.parse(bytes.toString('utf8')); } catch { return fail(new FetchError('That does not look like an Immich server.', 502, { reason: 'invalid JSON' })); }
                    } else {
                        body = new Response(bytes, { status: 200, headers: { 'content-type': type, 'content-length': String(bytes.length) } });
                    }
                    settled = true;
                    resolve(body);
                    finish(null);
                });

                // A stream: the body is handed on as it comes, through a
                // PassThrough that the caller pipes to the browser (so the
                // browser's pace holds the server back, and nothing is kept).
                // Destroying it (the viewer left) ends the request here.
                function passOn(contentType) {
                    const { PassThrough } = require('node:stream');
                    body = new PassThrough();
                    body.on('error', () => {}); // the caller listens too; nothing may go unhandled
                    body.on('close', () => { if (!finished) fail(new FetchError('The viewer left.', 499, { breaker: false, reason: 'viewer closed' })); });
                    let moved = Date.now();
                    const stall = () => after(Math.max(1, moved + limits.streamIdleMs - Date.now()), () => {
                        // The viewer not reading (a paused video) is not the server's doing: not logged.
                        if (Date.now() - moved >= limits.streamIdleMs) fail(body.writableNeedDrain ? new FetchError('The viewer stopped reading.', 504, { breaker: false, reason: 'viewer stopped reading' }) : late('stream stalled'));
                        else stall();
                    });
                    stall();
                    body.on('drain', () => { moved = Date.now(); });
                    let n = 0;
                    res.on('data', c => {
                        moved = Date.now();
                        n += c.length;
                        if (n > maxBytes) fail(new FetchError('That video is cut here; the player asks for the rest.', 502, { breaker: false, reason: `stream over ${maxBytes} bytes` }));
                    });
                    res.on('end', () => { ended = true; });
                    res.pipe(body);
                    body.on('finish', () => finish(null));
                    settled = true;
                    resolve({ status: res.statusCode, headers: { ...videoHeaders(res.headers), 'content-type': contentType }, body });
                }
            });
            req.end();
        });
    }

    // GET a video's playback file on `origin` (path: /api/assets/<uuid>/video/playback),
    // streamed: { status: 200|206, headers (the safe ones only), body (a
    // Readable to pipe on; destroy it to stop) }, or a FetchError: 429 when
    // the stream slots are full, 416 for a range the server refused. `range`:
    // the browser's Range header (passed on only in the strict form), `owner`:
    // who watches (the user id), for the per-user limit.
    const stream = (origin, path, params, { range = null, owner, maxBytes = limits.streamBytes } = {}) =>
        get(origin, path, params, { kind: 'video', range, owner, maxBytes });

    return {
        get, stream,
        _state: () => ({ active, queued: queue.length, breakers: new Map(breakers), streams: streams.active }),
        close: () => { agent.destroy(); streamAgent.destroy(); },
    };
}

let shared;
const client = () => (shared ??= createClient());

module.exports = {
    FetchError, addressProblem, hostnameProblem, parseExternalLink, hostnameOfOrigin,
    guardedLookup, createClient, client, testHatch, LIMITS, IMAGE_TYPES,
    parseIPv4, parseIPv6, parseDenyList, deniedBy, configProblem, denyConfig, ownRanges,
};
