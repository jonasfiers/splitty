// Trip photos from Immich albums (tripPhotos.js), end to end through the API
// (2026-12-03): Jonas's own Immich (a plain-http fake, as over the LAN) works
// exactly as before, and an album on another Immich server (an https fake
// with a certificate from the tests' own CA) only when IMMICH_EXTERNAL=on,
// with its key kept on the server, its videos played for members only (stills
// on follow links), bad answers refused, and the switch checked again on
// every read.
//
// The "other server" is on 127.0.0.1, which the API's address check refuses.
// The API reaches it through the test hatch (externalImmich.js testHatch):
// SPLITTY_TEST_IMMICH_HOST maps one name to 127.0.0.1:<port>, honoured only
// with NODE_ENV=test and the tests' own Neo4j, and tested to be ignored
// otherwise in externalImmich.test.js. Certificates are still verified:
// NODE_EXTRA_CA_CERTS makes the API trust the tests' CA.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setup, stopApi, restartApi, createUser, createGroup, client, run, apiLog, BASE } = require('./helpers');
const { makeCerts, startFakeImmich, album } = require('./fakeImmich');

const OWN_PUBLIC = 'https://immich.home.example.net';
const EXT = 'https://photos.example.org';
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const OWN_ALBUM = album({
    key: 'OWNKEY', id: U(1), name: 'Own album', cover: U(11),
    assets: [{ id: U(11), at: '2026-10-01T08:00:00.000Z' }, { id: U(12), at: '2026-10-01T09:00:00.000Z', image: false }],
});
const EXT_ALBUM = album({
    key: 'EXTKEY', id: U(2), name: 'Friend‮ album\u0007', cover: U(21),
    assets: [
        { id: U(21), at: '2026-10-02T08:00:00.000Z', lat: 38.7, lon: -9.1, fav: true },
        { id: U(22), at: '2026-10-02T09:00:00.000Z', image: false },
        { id: U(23), at: '2026-10-02T10:00:00.000Z', lat: 999, lon: -9.1, offset: 1e300 },
    ],
    // Ids that are not UUIDs would end up in Splitty's URLs: dropped.
    extraIds: ['../../../api/users', 'not-a-uuid', '00000000-0000-4000-8000-00000000002x'],
});
const REDIRECT = U(91), SVG = U(92), BIG = U(93), HANGING_VIDEO = U(94), HTML_VIDEO = U(95);
// Streams of HANGING_VIDEO: open now, and closed so far (by Splitty).
const hanging = { open: 0, closed: 0 };

let certs, own, ext, ann, bob, cas, g, tripId, otherTripId, ownAlbumId, extAlbumId;
before(async () => {
    certs = makeCerts(['photos.example.org']);
    own = await startFakeImmich({ albums: [OWN_ALBUM] });
    ext = await startFakeImmich({
        tls: certs.certs['photos.example.org'],
        albums: [EXT_ALBUM],
        // Links whose answers are not Immich's: refused with one message.
        specialKeys: {
            HTMLKEY: (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>router login</html>'); },
            REDIRKEY: (req, res) => { res.writeHead(302, { location: `${own.url}/api/shared-links/me?key=OWNKEY` }); res.end(); },
            BOOMKEY: (req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{}'); },
            NOTFOUNDKEY: (req, res) => { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"message":"Not Found"}'); },
            // A real-looking album whose months each take 5 s: slower than
            // the album deadline these tests give the API (2 s).
            SLOWKEY: (req, res) => {
                const json = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
                if (req.url.startsWith('/api/shared-links/me')) return json({ type: 'ALBUM', album: { id: U(3), albumName: 'Slow', updatedAt: '2026-10-05T10:00:00.000Z', assetCount: 60 } });
                setTimeout(() => json(req.url.startsWith('/api/timeline/buckets') ? Array.from({ length: 60 }, (_, i) => ({ timeBucket: `2026-${String((i % 12) + 1).padStart(2, '0')}-01T00:00:00.000Z` })) : { id: [] }), 5000);
            },
        },
        special: {
            // Answers that must never reach the browser (or another server).
            [REDIRECT]: (req, res) => { res.writeHead(302, { location: `${own.url}/api/assets/${U(11)}/thumbnail?key=OWNKEY&size=preview`, 'content-type': 'image/webp' }); res.end(); },
            [SVG]: (req, res) => { res.writeHead(200, { 'content-type': 'image/svg+xml' }); res.end('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'); },
            [BIG]: (req, res) => { res.writeHead(200, { 'content-type': 'image/webp', 'content-length': String(3 * 1024 * 1024) }); res.end(Buffer.alloc(3 * 1024 * 1024)); },
            // A video that starts and never finishes, as one being watched.
            [HANGING_VIDEO]: (req, res) => {
                hanging.open++;
                req.on('close', () => { hanging.open--; hanging.closed++; });
                res.writeHead(206, { 'content-type': 'video/quicktime', 'content-range': 'bytes 0-999999/1000000' });
                res.write(Buffer.alloc(1000));
            },
            [HTML_VIDEO]: (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<script>alert(1)</script>'); },
        },
    });
    await setup({
        env: {
            IMMICH_URL: own.url,
            IMMICH_PUBLIC_URL: OWN_PUBLIC,
            IMMICH_EXTERNAL: 'off',
            IMMICH_EXTERNAL_DENY: '2a02:1812:1422:9800::/64,203.0.113.7',
            IMMICH_EXTERNAL_ALBUM_MS: '2000',
            SPLITTY_TEST_IMMICH_HOST: `photos.example.org=127.0.0.1:${ext.port}`,
            NODE_EXTRA_CA_CERTS: certs.caFile,
        },
    });
    [ann, bob, cas] = await Promise.all(['Ann', 'Bob', 'Cas'].map(createUser));
    g = await createGroup([ann, bob], { title: 'Travellers' });
    const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    tripId = (await ann.api.post('/trips', { groupId: g, title: 'Lisbon', startDate: day(-10), endDate: day(5) })).body.id;
    otherTripId = (await ann.api.post('/trips', { groupId: g, title: 'Porto', startDate: day(-10), endDate: day(5) })).body.id;
});
after(async () => {
    await stopApi();
    await own?.close();
    await ext?.close();
    if (certs) fs.rmSync(certs.dir, { recursive: true, force: true });
});

const raw = (url, headers = {}, signal) => fetch(BASE + url, { headers, signal });
const waitFor = async (cond, ms = 5000) => { const t = Date.now(); while (!cond()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 25)); } };
const photoSig = claims => {
    const day = Math.floor(Date.now() / 86_400_000) * 86_400;
    return require('jsonwebtoken').sign({ ...claims, iat: day, exp: day + 2 * 86_400 }, `${require('./helpers').testSecret()}:trip-photo`);
};
const extRequests = () => ext.requests.length;

test('own Immich: added and read over the LAN exactly as before, videos play', async () => {
    const added = await ann.api.post(`/trips/${tripId}/albums`, { url: `${OWN_PUBLIC}/share/OWNKEY` });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    ownAlbumId = added.body.album.id;
    const { records } = await run('MATCH (a:PhotoAlbum {id: $id}) RETURN a.origin AS origin, a.shareKey AS key', { id: ownAlbumId });
    assert.equal(records[0].get('origin'), null, 'own albums have no origin');
    assert.equal(records[0].get('key'), 'OWNKEY');

    const list = await bob.api.get(`/trips/${tripId}/photos`);
    assert.equal(list.status, 200);
    assert.equal(list.body.otherServers, false);
    assert.deepEqual(list.body.albums.map(a => [a.name, a.count, a.server]), [['Own album', 2, undefined]]);
    const video = list.body.photos.find(p => p.id === U(12));
    assert.ok(video.video && video.play, 'own videos play');
    assert.ok(!JSON.stringify(list.body).includes('OWNKEY'), 'the key never reaches the browser');

    const thumb = await raw(list.body.photos[0].thumb);
    assert.equal(thumb.status, 200);
    assert.equal(thumb.headers.get('content-type'), 'image/webp');
    const play = await raw(video.play);
    assert.equal(play.status, 200);
    assert.equal(play.headers.get('content-type'), 'video/mp4');
    assert.ok(own.requests.every(r => r.query.key === 'OWNKEY'));
    assert.equal(extRequests(), 0, 'the other server is never asked');
    assert.equal((await cas.api.post(`/trips/${tripId}/albums`, { url: `${OWN_PUBLIC}/share/OWNKEY` })).status, 404, 'outsiders can not add');
});

test('switched off (the default): links to other servers are refused, stored ones are not read', async () => {
    const res = await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/EXTKEY` });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'Only shared links from immich.home.example.net work for now.', 'the message from before');
    // An album added while it was on, then switched off.
    await run(
        `MATCH (t:Trip {id: $tripId}), (u:User {id: $userId})
         CREATE (a:PhotoAlbum {id: 'stored-external', immichAlbumId: $albumId, name: 'Stored', shareKey: 'EXTKEY', origin: $origin, addedOn: datetime()})-[:PHOTOS_OF]->(t)
         CREATE (a)-[:ADDED_BY]->(u)`,
        { tripId: otherTripId, userId: ann.id, albumId: U(2), origin: EXT }
    );
    const list = await ann.api.get(`/trips/${otherTripId}/photos`);
    assert.equal(list.body.albums[0].error, 'Albums from other Immich servers are switched off on this server.');
    assert.equal(list.body.albums[0].server, 'photos.example.org');
    // A thumbnail link of the stored album (signatures are per album; made the same way).
    const jwt = require('jsonwebtoken');
    const day = Math.floor(Date.now() / 86_400_000) * 86_400;
    const storedSig = jwt.sign({ alb: 'stored-external', iat: day, exp: day + 2 * 86_400 }, `${require('./helpers').testSecret()}:trip-photo`);
    assert.equal((await raw(`/trips/photos/stored-external/${U(21)}/thumbnail?sig=${storedSig}`)).status, 503);
    assert.equal(extRequests(), 0, 'nothing was sent to the other server');
    await run("MATCH (a:PhotoAlbum {id: 'stored-external'}) DETACH DELETE a");
});

test('switched on: unsafe links are refused before anything is sent', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'on' });
    assert.match(apiLog(), /TEST HATCH: photos\.example\.org/);
    assert.match(apiLog(), /other Immich servers on; also refusing this host's own ranges/);
    for (const url of [
        'http://photos.example.org/share/EXTKEY',
        'https://photos.example.org:8443/share/EXTKEY',
        `https://photos.example.org:${ext.port}/share/EXTKEY`,
        'https://ann:pw@photos.example.org/share/EXTKEY',
        'https://127.0.0.1/share/EXTKEY',
        'https://2130706433/share/EXTKEY',
        'https://0x7f.0.0.1/share/EXTKEY',
        'https://[::1]/share/EXTKEY',
        'https://[::ffff:127.0.0.1]/share/EXTKEY',
        'https://localhost/share/EXTKEY',
        'https://immich.local/share/EXTKEY',
        'https://photos.example.org./share/EXTKEY',
        'https://photos.example.org/api/shared-links/me',
        'https://photos.example.org/share/EXT%2FKEY',
        'javascript:alert(1)',
    ]) {
        const res = await ann.api.post(`/trips/${tripId}/albums`, { url });
        assert.equal(res.status, 400, `${url}: ${JSON.stringify(res.body)}`);
    }
    assert.equal(extRequests(), 0);
});

test('an album on another server: checked to be an Immich album, key kept on the server', async () => {
    const notAlbum = await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/WRONGKEY` });
    assert.equal(notAlbum.status, 410, 'a key the server does not know');
    const added = await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/EXTKEY` });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    extAlbumId = added.body.album.id;
    assert.equal(added.body.album.name, 'Friend album', 'control and direction characters dropped');
    assert.equal((await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/EXTKEY` })).status, 409);
    const { records } = await run('MATCH (a:PhotoAlbum {id: $id}) RETURN a.origin AS origin, a.shareKey AS key', { id: extAlbumId });
    assert.equal(records[0].get('origin'), EXT);
    assert.equal(records[0].get('key'), 'EXTKEY');
    // What the server asked: only the fixed endpoints, the key in the query.
    for (const r of ext.requests) {
        assert.ok(['/api/shared-links/me', '/api/timeline/buckets', '/api/timeline/bucket'].includes(r.path), r.path);
        assert.equal(r.headers.host, `photos.example.org:${ext.port}`);
    }
    // The log names the server, never the key.
    assert.match(apiLog(), new RegExp(`album ${extAlbumId} on trip ${tripId} reads from https://photos\\.example\\.org`));
    assert.ok(!apiLog().includes('EXTKEY'));
});

test('its photos: through Splitty only, checked; videos play for members', async () => {
    const list = await bob.api.get(`/trips/${tripId}/photos`);
    assert.equal(list.status, 200);
    assert.equal(list.body.otherServers, true);
    const a = list.body.albums.find(x => x.id === extAlbumId);
    assert.deepEqual([a.count, a.server, a.error], [3, 'photos.example.org', undefined], 'the non-UUID ids are dropped');
    const ids = list.body.photos.filter(p => p.album === extAlbumId).map(p => p.id);
    assert.deepEqual(ids.sort(), [U(21), U(22), U(23)]);
    const odd = list.body.photos.find(p => p.id === U(23));
    assert.deepEqual([odd.lat, odd.lon, odd.at], [null, -9.1, '2026-10-02T10:00'], 'an impossible latitude is dropped, an impossible offset read as 0');
    const video = list.body.photos.find(p => p.id === U(22));
    assert.equal(video.video, true);
    assert.ok(video.play, 'members play another server\'s videos');
    assert.ok(!JSON.stringify(list.body).includes('EXTKEY'));

    const photo = list.body.photos.find(p => p.id === U(21));
    for (const url of [photo.thumb, photo.preview, video.thumb]) {
        const res = await raw(url);
        assert.equal(res.status, 200, url);
        assert.equal(res.headers.get('content-type'), 'image/webp');
        assert.match(res.headers.get('content-security-policy'), /sandbox/);
        assert.equal(res.headers.get('content-length'), String((await res.clone().arrayBuffer()).byteLength), 'the length of what was read in full');
    }
    // A follow link: anonymous viewers get the photos, through Splitty.
    const link = (await ann.api.post(`/trips/${tripId}/follow-links`, { photos: 'all' })).body.link;
    const view = await client(null).get(`/follow/${link.token}`);
    assert.equal(view.status, 200);
    const shown = view.body.photos.find(p => p.id === U(21));
    assert.ok(shown, JSON.stringify(view.body.photos));
    assert.equal(view.body.photos.find(p => p.id === U(22)).play, undefined);
    assert.equal(view.body.cover.id, U(11), 'the first album\'s cover');
    const followThumb = await raw(shown.thumb);
    assert.equal(followThumb.status, 200);
    assert.equal(followThumb.headers.get('content-type'), 'image/webp');
    assert.ok(!JSON.stringify(view.body).includes('EXTKEY') && !JSON.stringify(view.body).includes('photos.example.org'));
});

test('a follow link puts photos near tonight\'s stay on its rounded pin until check-out; members keep the exact spot', async () => {
    const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const fresh = async () => {
        const link = (await ann.api.post(`/trips/${tripId}/follow-links`, { photos: 'all' })).body.link;
        const { body } = await client(null).get(`/follow/${link.token}`);
        await ann.api.del(`/trips/${tripId}/follow-links/${link.token}`); // a trip takes only so many
        return { body, photo: body.photos.find(p => p.id === U(21)) };
    };
    const before = await fresh();
    assert.deepEqual([before.photo.lat, before.photo.lon], [38.7, -9.1], 'no stay: where it was taken');
    // The town is already known, so nothing is looked up.
    await run(
        `MATCH (t:Trip {id: $tripId})
         CREATE (p:Place {id: 'stay-place', name: 'SECRET-HOTEL', lat: 38.7051, lon: -9.1101, town: 'Lisbon', townAt: '38.7051,-9.1101'})-[:PLACE_OF]->(t)
         CREATE (i:TripItem:Stay {id: 'stay-item', title: 'SECRET-HOTEL', start: $start, end: $end})-[:PART_OF]->(t)
         CREATE (i)-[:AT]->(p)`,
        { tripId, start: `${day(-5)}T15:00`, end: `${day(2)}T11:00` }
    );
    try {
        const { body, photo } = await fresh();
        const pin = body.places.find(p => p.id === 'stay-place');
        assert.deepEqual([pin?.name, pin?.lat, pin?.lon], ['Lisbon', 38.7, -9.12], JSON.stringify(body.places));
        assert.deepEqual([photo.lat, photo.lon], [38.7, -9.12]);
        assert.ok(!JSON.stringify(body).includes('SECRET-HOTEL'));
        const member = (await ann.api.get(`/trips/${tripId}/photos`)).body.photos.find(p => p.id === U(21));
        assert.deepEqual([member.lat, member.lon], [38.7, -9.1]);
        await run("MATCH (i:TripItem {id: 'stay-item'}) SET i.end = $end", { end: `${day(-2)}T11:00` });
        const later = await fresh();
        assert.deepEqual([later.photo.lat, later.photo.lon], [38.7, -9.1], 'checked out: where it was taken');
        assert.ok(!JSON.stringify(later.body).includes('38.7051'), 'the stay itself stays rounded');
    } finally {
        await run("MATCH (n) WHERE n.id IN ['stay-place', 'stay-item'] DETACH DELETE n");
    }
});

test('its videos: follow viewers get stills and 404, members a Range stream through the guarded client', async () => {
    // Follow link first: no play link, and the video route refuses, asking nothing.
    const link = (await ann.api.post(`/trips/${tripId}/follow-links`, { photos: 'all' })).body.link;
    const view = await client(null).get(`/follow/${link.token}`);
    const shown = view.body.photos.find(p => p.id === U(22));
    assert.ok(shown?.video && shown.play === undefined, JSON.stringify(shown));
    const followVideo = shown.thumb.replace('/thumbnail', '/video');
    assert.equal((await raw(followVideo)).status, 404);
    assert.equal((await raw(followVideo, { range: 'bytes=0-' })).status, 404);
    assert.ok(!ext.requests.some(r => r.path.includes('/video')), 'never asked for a video for a follow viewer');

    // A member: 206 for a Range, the key only between Splitty and the server.
    const play = (await bob.api.get(`/trips/${tripId}/photos`)).body.photos.find(p => p.id === U(22)).play;
    const part = await raw(play, { range: 'bytes=1-2' });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), 'P4');
    assert.equal(part.headers.get('content-type'), 'video/mp4');
    assert.equal(part.headers.get('content-range'), 'bytes 1-2/4');
    assert.equal(part.headers.get('accept-ranges'), 'bytes');
    assert.equal(part.headers.get('cache-control'), 'private, no-store');
    assert.equal(part.headers.get('x-content-type-options'), 'nosniff');
    const asked = ext.requests.at(-1);
    assert.deepEqual([asked.path, asked.query.key, asked.headers.range, asked.headers.host], [`/api/assets/${U(22)}/video/playback`, 'EXTKEY', 'bytes=1-2', `photos.example.org:${ext.port}`]);
    const whole = await raw(play);
    assert.deepEqual([whole.status, await whole.text()], [200, 'MP4!']);
    assert.equal((await raw(play, { range: 'bytes=9-' })).status, 416);
    // Only one plain byte range is passed on.
    await (await raw(play, { range: 'bytes=0-1,2-3' })).text();
    assert.equal(ext.requests.at(-1).headers.range, undefined);

    // A link without a member (made before 2026-12-13, or forged from a
    // follow token), or for someone not on the trip: 404, nothing asked.
    const before = extRequests();
    const sigFree = play.replace(/sig=[^&]+/, `sig=${photoSig({ alb: extAlbumId })}`);
    const outsider = play.replace(/sig=[^&]+/, `sig=${photoSig({ alb: extAlbumId, sub: cas.id })}`);
    assert.equal((await raw(sigFree)).status, 404);
    assert.equal((await raw(outsider)).status, 404);
    assert.equal(extRequests(), before);

    // What is not a video, or a redirect, is refused; the target never asked.
    const ownBefore = own.requests.length;
    assert.equal((await raw(play.replace(U(22), HTML_VIDEO))).status, 502);
    assert.equal((await raw(play.replace(U(22), REDIRECT))).status, 502);
    assert.equal(own.requests.length, ownBefore);
    assert.ok(!apiLog().includes('EXTKEY'));
    // And thumbnails are not shut out by those (streams never feed the breaker).
    assert.equal((await raw(play.replace('/video?', '/thumbnail?'))).status, 200);
});

test('its videos: at most 3 streams per member (then 429); a viewer leaving closes the request to the server', async () => {
    const playOf = async user => (await user.api.get(`/trips/${tripId}/photos`)).body.photos.find(p => p.id === U(22)).play.replace(U(22), HANGING_VIDEO);
    const bobPlay = await playOf(bob), annPlay = await playOf(ann);
    const watching = [];
    for (let i = 0; i < 3; i++) {
        const ctrl = new AbortController();
        const res = await raw(bobPlay, { range: 'bytes=0-' }, ctrl.signal);
        assert.equal(res.status, 206);
        watching.push(ctrl);
    }
    await waitFor(() => hanging.open === 3);
    const full = await raw(bobPlay);
    assert.equal(full.status, 429);
    assert.equal(full.headers.get('retry-after'), '10');
    assert.match((await full.json()).error, /too many videos at once/);
    assert.equal(hanging.open, 3, 'the fourth never reached the server');
    // Another member is not held up by Bob's.
    const annCtrl = new AbortController();
    assert.equal((await raw(annPlay, {}, annCtrl.signal)).status, 206);
    annCtrl.abort();
    // Bob closes one: its request to the server is closed, and he can start another.
    const closedBefore = hanging.closed;
    watching.shift().abort();
    await waitFor(() => hanging.closed >= closedBefore + 2 && hanging.open === 2);
    const again = new AbortController();
    assert.equal((await raw(bobPlay, {}, again.signal)).status, 206);
    for (const c of [...watching, again]) c.abort();
    await waitFor(() => hanging.open === 0);
});

test('a slow album on another server never holds up the trip: deadline, then shown as unavailable', async () => {
    const day = n => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const trip = (await ann.api.post('/trips', { groupId: g, title: 'Faro', startDate: day(-10), endDate: day(5) })).body.id;
    assert.equal((await ann.api.post(`/trips/${trip}/albums`, { url: `${OWN_PUBLIC}/share/OWNKEY` })).status, 201);
    assert.equal((await ann.api.post(`/trips/${trip}/albums`, { url: `${EXT}/share/SLOWKEY` })).status, 201);
    const slowAsked = () => ext.requests.filter(r => r.query.key === 'SLOWKEY').length;
    let t = Date.now();
    const list = await bob.api.get(`/trips/${trip}/photos`);
    const took = Date.now() - t;
    assert.ok(took < 4000, `the trip answered after ${took} ms (deadline 2 s)`);
    assert.deepEqual(list.body.albums.map(a => [a.name, a.count, a.error]), [
        ['Own album', 2, undefined],
        ['Slow', 0, 'That Immich server could not be reached, or did not answer like an Immich server.'],
    ]);
    // A follow link's viewers do not wait for it either.
    const link = (await ann.api.post(`/trips/${trip}/follow-links`, { photos: 'all' })).body.link;
    t = Date.now();
    const view = await client(null).get(`/follow/${link.token}`);
    assert.ok(Date.now() - t < 1000, 'the unavailable album is remembered, not tried again at once');
    assert.equal(view.body.photos.length, 2, 'own Immich photos only');
    // The read that was cut off asks for no more months (one is under way).
    const asked = slowAsked();
    await new Promise(r => setTimeout(r, 6000));
    assert.ok(slowAsked() <= asked + 1, `${slowAsked() - asked} more requests after the deadline`);
    assert.match(apiLog(), /photos\.example\.org: album .* not read within 2000 ms/);
});

test('a redirect, an SVG or an oversized image from the other server is refused', async () => {
    const thumb = (await ann.api.get(`/trips/${tripId}/photos`)).body.photos.find(p => p.id === U(21)).thumb;
    const ownBefore = own.requests.length;
    for (const id of [REDIRECT, SVG, BIG]) {
        const res = await raw(thumb.replace(U(21), id));
        assert.equal(res.status, 502, id);
    }
    assert.equal(own.requests.length, ownBefore, 'the redirect target was never asked');
    // Not a UUID: refused before asking.
    const before = extRequests();
    assert.equal((await raw(thumb.replace(U(21), 'abc'))).status, 404);
    assert.notEqual((await raw(thumb.replace('/thumbnail?', '/original?'))).status, 200);
    assert.equal(extRequests(), before);
    // A good one afterwards: the server is not shut out by three bad answers.
    assert.equal((await raw(thumb)).status, 200);
});

test('switching it off stops all reads at once; own Immich carries on', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'off' });
    const before = extRequests();
    const list = await ann.api.get(`/trips/${tripId}/photos`);
    assert.equal(list.status, 200);
    const extAlbum = list.body.albums.find(a => a.id === extAlbumId);
    assert.equal(extAlbum.error, 'Albums from other Immich servers are switched off on this server.');
    const ownAlbum = list.body.albums.find(a => a.id === ownAlbumId);
    assert.deepEqual([ownAlbum.count, ownAlbum.error], [2, undefined]);
    const day = Math.floor(Date.now() / 86_400_000) * 86_400;
    const sig = require('jsonwebtoken').sign({ alb: extAlbumId, iat: day, exp: day + 2 * 86_400 }, `${require('./helpers').testSecret()}:trip-photo`);
    assert.equal((await raw(`/trips/photos/${extAlbumId}/${U(21)}/thumbnail?sig=${sig}`)).status, 503);
    const link = (await ann.api.post(`/trips/${tripId}/follow-links`, { photos: 'all' })).body.link;
    const view = await client(null).get(`/follow/${link.token}`);
    assert.ok(!view.body.photos.some(p => p.album === extAlbumId), 'follow viewers do not get them either');
    assert.equal(extRequests(), before, 'nothing was sent');
    // Removing it still works while switched off.
    assert.equal((await ann.api.del(`/trips/${tripId}/albums/${extAlbumId}`)).status, 200);
});

test('without IMMICH_EXTERNAL_DENY other servers stay off, whatever the switch says', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'on', IMMICH_EXTERNAL_DENY: '' });
    assert.match(apiLog(), /IMMICH_EXTERNAL_DENY is not set.*stay OFF/);
    const before = extRequests();
    assert.equal((await ann.api.get(`/trips/${tripId}/photos`)).body.otherServers, false);
    assert.equal((await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/EXTKEY` })).status, 400);
    assert.equal(extRequests(), before);
});

test('a malformed IMMICH_EXTERNAL_DENY keeps other servers off, whatever the switch says', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'on', IMMICH_EXTERNAL_DENY: '2a02:1812:1422:9800::/64,oops' });
    assert.match(apiLog(), /IMMICH_EXTERNAL_DENY: .*oops.*stay OFF/);
    const before = extRequests();
    assert.equal((await ann.api.get(`/trips/${tripId}/photos`)).body.otherServers, false);
    const res = await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/EXTKEY` });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'Only shared links from immich.home.example.net work for now.');
    assert.equal(extRequests(), before);
});

test('anything but a real Immich answer gets one and the same message (no probing)', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'on', IMMICH_EXTERNAL_DENY: '2a02:1812:1422:9800::/64' });
    assert.equal((await ann.api.get(`/trips/${tripId}/photos`)).body.otherServers, true, 'a valid list leaves it on');
    const answers = [];
    for (const key of ['HTMLKEY', 'REDIRKEY', 'BOOMKEY', 'NOTFOUNDKEY']) {
        const res = await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/${key}` });
        answers.push(`${res.status} ${res.body.error}`);
    }
    assert.equal(new Set(answers).size, 1, answers.join(' / '));
    assert.equal(answers[0], '502 That Immich server could not be reached, or did not answer like an Immich server.');
    // The details are in the log, the keys are not.
    assert.match(apiLog(), /photos\.example\.org: content-type text\/html/);
    assert.match(apiLog(), /photos\.example\.org: redirect 302/);
    assert.ok(!/HTMLKEY|REDIRKEY|BOOMKEY|NOTFOUNDKEY/.test(apiLog()));
});

test('adding from other servers is rate-limited per user', async () => {
    await restartApi({ IMMICH_EXTERNAL: 'on' });
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await bob.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/NOPE${i}` })).status);
    assert.deepEqual(statuses, [...Array(10).fill(410), 429]);
    // Another user is not affected, and own-Immich links are never limited.
    assert.equal((await ann.api.post(`/trips/${tripId}/albums`, { url: `${EXT}/share/NOPE` })).status, 410);
    assert.equal((await bob.api.post(`/trips/${tripId}/albums`, { url: `${OWN_PUBLIC}/share/OWNKEY` })).status, 409, 'already there, not 429');
});
