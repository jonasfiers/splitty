// A made-up Immich for the photo tests (2026-12-03): just the shared-link
// endpoints Splitty reads, with one album, recording every request. Over
// plain http it stands in for Jonas's own Immich (reached over the LAN);
// over https, with a certificate from the tests' own CA (makeCerts), for
// another Immich server on the internet.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

// A throwaway CA and one certificate per name, made with the openssl CLI:
// { dir, caFile, ca, certs: { name: { key, cert } } }. Remove `dir` after.
function makeCerts(names) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'splitty-test-tls-'));
    const f = n => path.join(dir, n);
    const ssl = args => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    ssl(['req', '-x509', '-new', ...ec, '-keyout', f('ca.key'), '-out', f('ca.crt'), '-days', '2', '-subj', '/CN=Splitty test CA',
        '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
    const certs = {};
    for (const name of names) {
        fs.writeFileSync(f(`${name}.ext`), `subjectAltName=DNS:${name}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`);
        ssl(['req', '-new', ...ec, '-keyout', f(`${name}.key`), '-out', f(`${name}.csr`), '-subj', `/CN=${name}`]);
        ssl(['x509', '-req', '-in', f(`${name}.csr`), '-CA', f('ca.crt'), '-CAkey', f('ca.key'), '-CAcreateserial',
            '-out', f(`${name}.crt`), '-days', '2', '-extfile', f(`${name}.ext`)]);
        certs[name] = { key: fs.readFileSync(f(`${name}.key`)), cert: fs.readFileSync(f(`${name}.crt`)) };
    }
    return { dir, caFile: f('ca.crt'), ca: fs.readFileSync(f('ca.crt')), certs };
}

// A tiny valid WebP (1x1), what Immich sends as a thumbnail.
const WEBP = Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=', 'base64');

// The album: `key` (or `slug`) opens it; assets as Immich's columnar
// timeline. `extraIds`: ids that are put into the timeline as they are
// (e.g. not UUIDs), to see what Splitty does with them.
function album({ key, slug, id, name, assets, extraIds = [], cover = null }) {
    return { key, slug, id, name, assets, extraIds, cover };
}

// Starts the server on 127.0.0.1 (a free port). `tls`: { key, cert } for
// https. `special`: { assetId: (req, res) => void } answers for one asset's
// thumbnail, for redirects, wrong types and the like. `specialKeys`:
// { key: (req, res) => void } answers for every request with that key.
async function startFakeImmich({ tls = null, albums = [], special = {}, specialKeys = {} } = {}) {
    const requests = [];
    const handler = (req, res) => {
        const url = new URL(req.url, 'http://x');
        const q = Object.fromEntries(url.searchParams);
        requests.push({ method: req.method, path: url.pathname, query: q, headers: req.headers });
        if (q.key && specialKeys[q.key]) return specialKeys[q.key](req, res);
        const a = albums.find(x => (x.key && q.key === x.key) || (x.slug && q.slug === x.slug));
        const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
        if (!a) return json(401, { message: 'Invalid share key' });
        if (url.pathname === '/api/shared-links/me') {
            return json(200, {
                type: 'ALBUM', key: 'not-shown',
                album: { id: a.id, albumName: a.name, updatedAt: '2026-10-05T10:00:00.000Z', assetCount: a.assets.length, albumThumbnailAssetId: a.cover },
            });
        }
        if (q.albumId && q.albumId !== a.id) return json(400, { message: 'Not this album' });
        if (url.pathname === '/api/timeline/buckets') return json(200, [{ timeBucket: '2026-10-01T00:00:00.000Z', count: a.assets.length }]);
        if (url.pathname === '/api/timeline/bucket') {
            const all = [...a.assets, ...a.extraIds.map(id => ({ id, at: '2026-10-02T09:00:00.000Z', image: true }))];
            return json(200, {
                id: all.map(x => x.id),
                fileCreatedAt: all.map(x => x.at),
                localOffsetHours: all.map(x => x.offset ?? 2),
                latitude: all.map(x => x.lat ?? null),
                longitude: all.map(x => x.lon ?? null),
                ratio: all.map(() => 1.5),
                isImage: all.map(x => x.image !== false),
                isFavorite: all.map(x => !!x.fav),
                isTrashed: all.map(() => false),
            });
        }
        const m = url.pathname.match(/^\/api\/assets\/([^/]+)\/(thumbnail|video\/playback)$/);
        if (m) {
            if (special[m[1]]) return special[m[1]](req, res);
            if (!a.assets.some(x => x.id === m[1])) return json(404, { message: 'Not in this album' });
            if (m[2] === 'thumbnail') { res.writeHead(200, { 'content-type': 'image/webp', 'content-length': WEBP.length }); return res.end(WEBP); }
            // A tiny "video", with a single byte range as Immich answers it.
            const VIDEO = 'MP4!';
            const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
            if (r) {
                const from = Number(r[1]), to = Math.min(r[2] === '' ? VIDEO.length - 1 : Number(r[2]), VIDEO.length - 1);
                if (from > to) { res.writeHead(416, { 'content-range': `bytes */${VIDEO.length}` }); return res.end(); }
                res.writeHead(206, { 'content-type': 'video/mp4', 'content-length': to - from + 1, 'content-range': `bytes ${from}-${to}/${VIDEO.length}`, 'accept-ranges': 'bytes' });
                return res.end(VIDEO.slice(from, to + 1));
            }
            res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': VIDEO.length, 'accept-ranges': 'bytes' });
            return res.end(VIDEO);
        }
        json(404, { message: 'No such endpoint' });
    };
    const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    return {
        port,
        requests,
        url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
        close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
    };
}

module.exports = { makeCerts, startFakeImmich, album, WEBP };
