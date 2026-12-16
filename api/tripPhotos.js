// Photos on a trip, from Immich albums shared by link (2026-11-18).
//
// A trip member pastes an Immich album's shared link; Splitty keeps the link's
// key on a PhotoAlbum node and reads the album through it: the photos' times
// and places, and their thumbnails, which the Splitty server passes through so
// members never talk to Immich themselves. The key gives access to that album
// only (Immich enforces it) and is never sent to the browser. Revoking the
// link in Immich cuts Splitty off.
//
//   (:PhotoAlbum {id, immichAlbumId, name, shareKey | shareSlug, origin?, addedOn})
//       -[:PHOTOS_OF]->(:Trip), -[:ADDED_BY]->(:User)
//
// Two kinds of album, told apart ONLY by `origin` on the node:
// - No origin: Jonas's own Immich (links to IMMICH_PUBLIC_URL), reached over
//   the LAN at IMMICH_URL. Unchanged since 2026-11-18; every album made
//   before 2026-12-03 is one of these.
// - origin 'https://<host>': another Immich server on the internet (a
//   friend's), since 2026-12-03. Every request to it goes through
//   externalImmich.js (address checks, pinning, no redirects, caps, limits:
//   read its header). Off unless IMMICH_EXTERNAL=on, checked both when adding
//   an album and on every read, so switching it off stops all traffic to
//   other servers at once. Their videos play for trip members only (since
//   2026-12-13, streamVideo); follow-link viewers get them as stills. Their
//   data is checked more strictly (fetchPhotos), and they are re-read less
//   often (FRESH_EXTERNAL_MS).

const driver = require('./neo4j');
const external = require('./externalImmich');

const INTERNAL = (process.env.IMMICH_URL || '').replace(/\/+$/, '');
const PUBLIC_ORIGIN = (() => {
    try { return new URL(process.env.IMMICH_PUBLIC_URL).origin; } catch { return null; }
})();
const ownEnabled = () => Boolean(INTERNAL && PUBLIC_ORIGIN);
// The kill switch for other servers: exactly "on", read on every use, and
// never on while IMMICH_EXTERNAL_DENY is malformed (externalImmich.js).
const externalOn = () => process.env.IMMICH_EXTERNAL === 'on' && !external.configProblem();
const enabled = () => ownEnabled() || externalOn();

const TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 5 * 60_000; // x12: a full re-read at least hourly, changed or not
const MAX_PHOTOS = 3000;      // per album
const MAX_BUCKETS = 60;       // months per album
const MAX_ALBUMS = 10;        // per trip
const TRIP_ACCESS = '(:User {id: $userId})-[:MEMBER_OF]->(:Group)<-[:PLANNED_IN]-(t:Trip {id: $tripId})';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Other servers: bytes per answer (a month of an album is well under 1 MB).
const EXTERNAL_MAX = { json: 4 * 1024 * 1024, thumbnail: 2 * 1024 * 1024, preview: 10 * 1024 * 1024 };
// Other servers: album-add attempts per user (each one reaches that server).
const EXTERNAL_ADDS = { limit: 10, windowMs: 15 * 60_000 };

class PhotoError extends Error {
    // `transient`: busy or switched off, worth retrying in a few seconds.
    constructor(message, status = 400, { transient = false } = {}) { super(message); this.status = status; this.transient = transient; }
}

// The key (or slug) in a shared link, and for another server its origin:
// { origin: null | 'https://host', shareKey | shareSlug }, or a PhotoError.
// Links to our own Immich are read exactly as before.
function parseShareLink(input) {
    let url;
    try { url = new URL(String(input || '').trim()); } catch { throw new PhotoError('That is not a link.'); }
    if (PUBLIC_ORIGIN && url.origin === PUBLIC_ORIGIN) {
        const m = url.pathname.match(/^\/(share|s)\/([A-Za-z0-9_-]{1,200})\/?$/);
        if (!m) throw new PhotoError('That is not a shared album link. In Immich: open the album › Share › Create link, and paste that.');
        return m[1] === 'share' ? { origin: null, shareKey: m[2] } : { origin: null, shareSlug: m[2] };
    }
    if (!externalOn()) {
        throw new PhotoError(PUBLIC_ORIGIN ? `Only shared links from ${PUBLIC_ORIGIN.replace(/^https?:\/\//, '')} work for now.` : 'Photos are not set up on this server.');
    }
    try {
        const { origin, shareKey, shareSlug } = external.parseExternalLink(input);
        return shareKey ? { origin, shareKey } : { origin, shareSlug };
    } catch (err) {
        if (err instanceof external.FetchError) throw new PhotoError(err.message, err.status);
        throw err;
    }
}

const authQuery = a => (a.shareKey ? { key: a.shareKey } : { slug: a.shareSlug });

async function immich(path, auth, params = {}, { raw = false, maxBytes } = {}) {
    if (auth.origin) return externalImmich(path, auth, params, { raw, maxBytes });
    const qs = new URLSearchParams({ ...params, ...authQuery(auth) });
    let res;
    try {
        res = await fetch(`${INTERNAL}/api${path}?${qs}`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: raw ? 'image/*' : 'application/json' } });
    } catch {
        throw new PhotoError('Immich could not be reached.', 502);
    }
    if (res.status === 401 || res.status === 403) throw new PhotoError('Immich refused the link: it may have been removed, expired, or have a password (not supported).', 410);
    if (res.status === 404) throw new PhotoError('Not found in Immich.', 404);
    if (!res.ok) throw new PhotoError(`Immich answered ${res.status}.`, 502);
    return raw ? res : res.json();
}

// The same request to another Immich server, through externalImmich.js; the
// kill switch is checked here, so it holds for every kind of read.
//
// Whatever goes wrong on the way (no such name, an address that is not
// public or is denied, a closed port, a bad certificate, a redirect, a
// timeout, an answer that is not Immich's), members get ONE message and
// status: different ones would let a member probe which addresses answer on
// port 443 from Splitty's server. The details go to the log (without keys).
// Only answers that need a real Immich behind a valid certificate keep
// their own message: the link refused (410) or a photo not found (404).
const UNREACHABLE = 'That Immich server could not be reached, or did not answer like an Immich server.';
async function externalImmich(path, auth, params, { raw, maxBytes }) {
    if (!externalOn()) throw new PhotoError('Albums from other Immich servers are switched off on this server.', 503, { transient: true });
    try {
        return await external.client().get(auth.origin, `/api${path}`, { ...params, ...authQuery(auth) },
            raw ? { kind: 'image', maxBytes } : { kind: 'json', maxBytes: EXTERNAL_MAX.json });
    } catch (err) {
        if (!(err instanceof external.FetchError)) throw err;
        if (err.status < 500) throw new PhotoError(err.message, err.status);
        throw new PhotoError(UNREACHABLE, 502, { transient: err.status === 503 });
    }
}

// Album names from another server: plain text, no control characters.
const cleanName = (name, origin) => {
    const s = typeof name === 'string' ? name : '';
    return (origin ? s.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim() : s).slice(0, 120) || 'Album';
};

// What a shared link points at: { immichAlbumId, name }; only album links.
async function describeLink(auth) {
    // A 404 here never comes from a real Immich (an unknown key is 401, kept as
    // "refused"): it is a website at that address, so it gets the one message.
    const link = await immich('/shared-links/me', auth).catch(err => {
        if (auth.origin && err instanceof PhotoError && err.status === 404) throw new PhotoError(UNREACHABLE, 502);
        throw err;
    });
    if (auth.origin && (!link || typeof link !== 'object' || typeof link.type !== 'string')) throw new PhotoError(UNREACHABLE, 502);
    if (link.type !== 'ALBUM' || !link.album?.id) throw new PhotoError('That link shares single photos, not an album. Share the album itself.');
    if (auth.origin && !UUID.test(String(link.album.id))) throw new PhotoError(UNREACHABLE, 502);
    return { immichAlbumId: link.album.id, name: auth.origin ? cleanName(link.album.albumName, auth.origin) : (link.album.albumName || 'Album').slice(0, 120) };
}

// Wall-clock time where the photo was taken ('YYYY-MM-DDTHH:mm'), like trip
// times: Immich gives UTC plus the offset of the place.
const localMoment = (utc, offsetHours) => {
    const t = Date.parse(utc);
    if (Number.isNaN(t)) return null;
    const local = new Date(t + (Number(offsetHours) || 0) * 3600_000);
    return Number.isNaN(local.getTime()) ? null : local.toISOString().slice(0, 16);
};

// What another server sends is checked before Splitty uses it: ids go into
// URLs (only UUIDs), places onto the map (real coordinates only), and the
// month names back into its own requests (only timestamps).
const BUCKET = /^\d{4}-\d{2}-\d{2}[0-9T:.Z+-]{0,30}$/;
const inRange = (v, max) => (Number.isFinite(v) && Math.abs(v) <= max ? v : null);

// Another server's album is read within this, all its requests together
// (the months of a big album are one request each, and a server can make each
// one slow): IMMICH_EXTERNAL_ALBUM_MS, 2 s to 120 s, 45 s by default. Past
// it, the album shows as unavailable, and stays so for SLOW_ERROR_TTL_MS
// before it is tried again.
const EXTERNAL_ALBUM_MS = (() => {
    const v = Number(process.env.IMMICH_EXTERNAL_ALBUM_MS);
    return Number.isInteger(v) && v >= 2_000 && v <= 120_000 ? v : 45_000;
})();
const SLOW_ERROR_TTL_MS = 30_000;
const tooSlow = () => Object.assign(new PhotoError(UNREACHABLE, 502), { cacheMs: SLOW_ERROR_TTL_MS });

async function fetchPhotos(album, deadline = null) {
    const auth = album;
    const strict = Boolean(album.origin);
    const params = { albumId: album.immichAlbumId, order: 'asc' };
    let buckets = await immich('/timeline/buckets', auth, params);
    if (strict) buckets = Array.isArray(buckets) ? buckets.filter(b => typeof b?.timeBucket === 'string' && BUCKET.test(b.timeBucket)) : [];
    buckets = buckets.slice(0, MAX_BUCKETS);
    const photos = [];
    for (const b of buckets) {
        if (photos.length >= MAX_PHOTOS) break; // no more requests once full
        if (deadline && Date.now() > deadline) throw tooSlow(); // and none past the deadline
        const col = await immich('/timeline/bucket', auth, { ...params, timeBucket: b.timeBucket, withCoordinates: 'true' });
        if (strict && !Array.isArray(col?.id)) continue;
        for (let i = 0; i < (col.id || []).length && photos.length < MAX_PHOTOS; i++) {
            if (col.isTrashed?.[i]) continue;
            if (strict && !(typeof col.id[i] === 'string' && UUID.test(col.id[i]))) continue;
            const lat = col.latitude?.[i], lon = col.longitude?.[i];
            const ratio = Number(col.ratio?.[i]) || 1;
            photos.push({
                id: col.id[i],
                at: localMoment(col.fileCreatedAt?.[i], strict ? inRange(Number(col.localOffsetHours?.[i]), 18) : col.localOffsetHours?.[i]),
                lat: strict ? inRange(lat, 90) : Number.isFinite(lat) ? lat : null,
                lon: strict ? inRange(lon, 180) : Number.isFinite(lon) ? lon : null,
                ratio: strict ? Math.min(10, Math.max(0.1, ratio)) : ratio,
                video: col.isImage ? !col.isImage[i] : false,
                // Starred in Immich: a follow link can show only these.
                favourite: !!col.isFavorite?.[i],
                // Another server's: its videos play for members only, a
                // follow link shows them as stills (streamVideo).
                ...(strict ? { external: true } : {}),
            });
        }
    }
    return photos;
}

// The album's state in one cheap request (~50 ms): its change time and photo
// count (adding or removing a photo changes it), and its cover photo.
async function fingerprint(album) {
    const link = await immich('/shared-links/me', album);
    if (album.origin) {
        const cover = link?.album?.albumThumbnailAssetId;
        const at = link?.album?.updatedAt, n = link?.album?.assetCount;
        return { print: `${typeof at === 'string' ? at.slice(0, 40) : ''}|${Number.isFinite(n) ? n : ''}`, cover: typeof cover === 'string' && UUID.test(cover) ? cover : null };
    }
    return { print: `${link.album?.updatedAt ?? ''}|${link.album?.assetCount ?? ''}`, cover: link.album?.albumThumbnailAssetId ?? null };
}

// The album's photos, re-read only when Immich says it changed: checked at
// most every FRESH_MS, so a photo removed in Immich is gone from the trip
// within seconds, while an unchanged album costs one small request.
const FRESH_MS = 30_000;
// Another server is asked less often, whoever is looking (a follow link can
// have many viewers): at most every 2 minutes, and "fresh" (the follow sheet
// opening) at most every 30 seconds.
const FRESH_EXTERNAL_MS = 2 * 60_000;
const FRESH_EXTERNAL_FORCED_MS = 30_000;
const cache = new Map(); // album node id -> { at, print, photos } | { at, error }
// `fresh` reads it again regardless: starring a photo in Immich does not
// change the album's state, so the follow sheet asks for this when it opens.
// Reads in progress, per album: viewers arriving together (a follow link
// shared in a group chat) wait for the same read instead of each starting one.
const reading = new Map(); // album node id -> Promise<photos>
async function photosOf(album, { fresh = false } = {}) {
    const running = reading.get(album.id);
    if (running) return running;
    const read = readPhotos(album, { fresh }).finally(() => reading.delete(album.id));
    reading.set(album.id, read);
    return read;
}

// A broken link is remembered for a minute; being busy or switched off
// (transient) for a few seconds only.
const ERROR_TTL_MS = 60_000;
const TRANSIENT_ERROR_TTL_MS = 5_000;
async function readPhotos(album, { fresh }) {
    const cached = cache.get(album.id);
    const forced = fresh && !(album.origin && cached && Date.now() - cached.at < FRESH_EXTERNAL_FORCED_MS);
    const hit = forced ? null : cached;
    const errorTtl = hit?.error?.transient ? TRANSIENT_ERROR_TTL_MS : hit?.error?.cacheMs || ERROR_TTL_MS;
    if (hit && Date.now() - hit.at < (hit.error ? errorTtl : album.origin ? FRESH_EXTERNAL_MS : FRESH_MS)) {
        if (hit.error) throw hit.error;
        return hit.photos;
    }
    const deadline = album.origin ? Date.now() + EXTERNAL_ALBUM_MS : null;
    const work = (async () => {
        const { print, cover } = await fingerprint(album);
        if (hit?.photos && hit.print === print && Date.now() - hit.at < CACHE_TTL_MS * 12) {
            hit.at = Date.now();
            hit.cover = cover;
            return hit.photos;
        }
        const photos = await fetchPhotos(album, deadline);
        cache.set(album.id, { at: Date.now(), print, photos, cover });
        return photos;
    })();
    try {
        if (!deadline) return await work;
        // Nobody waits past the deadline. The read still running stops at
        // its next request (fetchPhotos checks the deadline too).
        work.catch(() => {});
        let timer;
        const late = new Promise((_, reject) => { timer = setTimeout(() => reject(tooSlow()), deadline - Date.now()); });
        try {
            return await Promise.race([work, late]);
        } finally {
            clearTimeout(timer);
        }
    } catch (err) {
        if (err.cacheMs === SLOW_ERROR_TTL_MS) console.warn(`[photos] ${album.origin}: album ${album.id} not read within ${EXTERNAL_ALBUM_MS} ms`);
        // A broken link is remembered for a minute, not retried on every load.
        cache.set(album.id, { at: Date.now(), error: err });
        throw err;
    }
}

// The album's cover photo in Immich (its id), as last read by photosOf.
const coverOf = album => cache.get(album.id)?.cover ?? null;

const albumProps = r => {
    const a = r.get('a').properties;
    return { id: a.id, immichAlbumId: a.immichAlbumId, name: a.name, shareKey: a.shareKey, shareSlug: a.shareSlug, origin: a.origin ?? null, addedBy: r.get('addedBy') };
};

async function albumsOfTrip(tripId, userId) {
    const { records } = await driver.executeQuery(
        `MATCH ${TRIP_ACCESS}
         OPTIONAL MATCH (a:PhotoAlbum)-[:PHOTOS_OF]->(t)
         OPTIONAL MATCH (a)-[:ADDED_BY]->(u:User)
         RETURN t.id AS tripId, a, u.name AS addedBy ORDER BY a.addedOn`,
        { tripId, userId }
    );
    if (records.length === 0) return null; // no access
    return records.filter(r => r.get('a')).map(albumProps);
}

// The trip's albums and their photos, for a member. Null without access.
async function tripPhotos(tripId, userId, { fresh = false } = {}) {
    const albums = await albumsOfTrip(tripId, userId);
    if (!albums) return null;
    const out = { albums: [], photos: [] };
    // Albums are read side by side: a slow one (another server) never holds
    // up the others (own Immich).
    const read = await Promise.allSettled(albums.map(a => photosOf(a, { fresh })));
    albums.forEach((a, i) => {
        // Another server's albums say which: the members see where it comes from.
        const server = a.origin ? { server: a.origin.replace(/^https:\/\//, '') } : {};
        if (read[i].status === 'fulfilled') {
            const photos = read[i].value;
            out.albums.push({ id: a.id, name: a.name, addedBy: a.addedBy, count: photos.length, ...server });
            for (const p of photos) out.photos.push({ ...p, album: a.id });
        } else {
            out.albums.push({ id: a.id, name: a.name, addedBy: a.addedBy, count: 0, error: read[i].reason?.message, ...server });
        }
    });
    out.photos.sort((x, y) => (x.at || '').localeCompare(y.at || ''));
    return out;
}

// Album-add attempts per user that reach another server (EXTERNAL_ADDS).
const addAttempts = new Map(); // userId -> [time, ...]
function countExternalAttempt(userId) {
    const now = Date.now();
    const recent = (addAttempts.get(userId) || []).filter(t => now - t < EXTERNAL_ADDS.windowMs);
    if (recent.length >= EXTERNAL_ADDS.limit) {
        addAttempts.set(userId, recent);
        throw new PhotoError('Too many albums tried from other servers; wait a few minutes.', 429);
    }
    recent.push(now);
    addAttempts.set(userId, recent);
    if (addAttempts.size > 10_000) for (const [k, v] of addAttempts) if (!v.some(t => now - t < EXTERNAL_ADDS.windowMs)) addAttempts.delete(k);
}

async function addAlbum(tripId, userId, link) {
    const auth = parseShareLink(link);
    const albums = await albumsOfTrip(tripId, userId);
    if (!albums) throw new PhotoError('Trip not found', 404);
    if (albums.length >= MAX_ALBUMS) throw new PhotoError(`A trip can have at most ${MAX_ALBUMS} albums.`);
    if (auth.origin) countExternalAttempt(userId);
    const { immichAlbumId, name } = await describeLink(auth);
    if (albums.some(a => a.immichAlbumId === immichAlbumId && (a.origin ?? null) === auth.origin)) throw new PhotoError('That album is already on this trip.', 409);
    const { records } = await driver.executeQuery(
        `MATCH ${TRIP_ACCESS}
         MATCH (u:User {id: $userId})
         CREATE (a:PhotoAlbum {id: randomUUID(), immichAlbumId: $immichAlbumId, name: $name, addedOn: datetime()})-[:PHOTOS_OF]->(t)
         CREATE (a)-[:ADDED_BY]->(u)
         SET a.shareKey = $shareKey, a.shareSlug = $shareSlug, a.origin = $origin
         RETURN a.id AS id`,
        { tripId, userId, immichAlbumId, name, shareKey: auth.shareKey ?? null, shareSlug: auth.shareSlug ?? null, origin: auth.origin }
    );
    const id = records[0].get('id');
    // Which other server an album reads from, for Jonas (never the key).
    if (auth.origin) console.log(`[photos] album ${id} on trip ${tripId} reads from ${auth.origin}`);
    return { id, name };
}

async function removeAlbum(tripId, userId, albumId) {
    const { records } = await driver.executeQuery(
        `MATCH ${TRIP_ACCESS}
         MATCH (a:PhotoAlbum {id: $albumId})-[:PHOTOS_OF]->(t)
         DETACH DELETE a
         RETURN 1 AS ok`,
        { tripId, userId, albumId }
    );
    cache.delete(albumId);
    return records.length > 0;
}

// For the signed thumbnail route: the album's link, no member check (the
// signature is the proof). Null when the album is gone.
async function albumForThumbnail(albumId) {
    const { records } = await driver.executeQuery(
        `MATCH (a:PhotoAlbum {id: $albumId}) OPTIONAL MATCH (a)-[:ADDED_BY]->(u:User) RETURN a, u.name AS addedBy`,
        { albumId }
    );
    return records.length ? albumProps(records[0]) : null;
}

// Whether `userId` is (still) a member of the trip the album is on: checked
// before another server's video is streamed, as a signed link lives two days.
async function isAlbumMember(albumId, userId) {
    if (typeof userId !== 'string' || !userId) return false;
    const { records } = await driver.executeQuery(
        `MATCH (:User {id: $userId})-[:MEMBER_OF]->(:Group)<-[:PLANNED_IN]-(:Trip)<-[:PHOTOS_OF]-(:PhotoAlbum {id: $albumId}) RETURN 1 AS ok LIMIT 1`,
        { albumId, userId }
    );
    return records.length > 0;
}

// Immich's image response for one photo of the album (size thumbnail|preview).
// Immich checks the photo is in the album the key is for.
async function thumbnail(album, assetId, size) {
    if (!UUID.test(assetId)) throw new PhotoError('Not found', 404);
    if (album.origin) {
        if (!['thumbnail', 'preview'].includes(size)) throw new PhotoError('Not found', 404);
        return immich(`/assets/${assetId}/thumbnail`, album, { size }, { raw: true, maxBytes: EXTERNAL_MAX[size] });
    }
    return immich(`/assets/${assetId}/thumbnail`, album, { size }, { raw: true });
}

// A video of the album, streamed to `res` (2026-11-18): Immich's playback
// file (the original, or its web-friendly transcode), passed through with
// Range requests so the player can start at once and seek. Only the response
// headers wait on the timeout; the body may take as long as the viewer
// watches, and stops when they close the viewer.
//
// `member`: the user id from the member route's signed link. Another
// server's videos play ONLY then (2026-12-13), and only while that user is
// still on the trip: a stream holds a connection to someone's home server
// for as long as one watches and can be gigabytes, so it is for the trip's
// members, within externalImmich.js's stream limits (per user, per server,
// in total). The follow route never passes `member`: its anonymous viewers
// get those videos as stills (no `play` link), and 404 here.
const VIDEO_HEADERS = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];
const RANGE = /^bytes=\d*-\d*$/;
async function streamVideo(album, assetId, req, res, cacheControl, { member = null } = {}) {
    if (!UUID.test(assetId)) throw new PhotoError('Not found', 404);
    if (album.origin) return streamExternalVideo(album, assetId, req, res, member);
    const qs = new URLSearchParams(authQuery(album));
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    res.on('close', () => abort.abort());
    const headers = { accept: 'video/*' };
    const range = req.headers.range;
    if (typeof range === 'string' && RANGE.test(range)) headers.range = range;
    let upstream;
    try {
        upstream = await fetch(`${INTERNAL}/api/assets/${assetId}/video/playback?${qs}`, { signal: abort.signal, headers });
    } catch {
        throw new PhotoError('Immich could not be reached.', 502);
    } finally {
        clearTimeout(timer);
    }
    if (upstream.status === 401 || upstream.status === 403) throw new PhotoError('Immich refused the link.', 410);
    if (upstream.status === 404) throw new PhotoError('Not found', 404);
    if (upstream.status === 416) { res.status(416).end(); return; }
    if (!upstream.ok) throw new PhotoError(`Immich answered ${upstream.status}.`, 502);
    const type = upstream.headers.get('content-type') || '';
    if (!type.startsWith('video/')) { upstream.body?.cancel(); throw new PhotoError('Not a video.', 502); }
    res.status(upstream.status);
    for (const h of VIDEO_HEADERS) { const v = upstream.headers.get(h); if (v) res.set(h, v); }
    res.set({ 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD' || !upstream.body) { upstream.body?.cancel(); res.end(); return; }
    require('stream').Readable.fromWeb(upstream.body).on('error', () => res.destroy()).pipe(res);
}

// Another server's video, for a member, through externalImmich.js's stream():
// the same guarded connection as its photos, the video path template only,
// strict Range, video/* only, the safe headers only, nothing kept (no-store,
// and the body only passes through). The upstream request ends when the
// viewer goes away.
async function streamExternalVideo(album, assetId, req, res, member) {
    if (!member || !(await isAlbumMember(album.id, member))) throw new PhotoError('Not found', 404);
    if (!externalOn()) throw new PhotoError('Albums from other Immich servers are switched off on this server.', 503, { transient: true });
    const range = typeof req.headers.range === 'string' && RANGE.test(req.headers.range) ? req.headers.range : null;
    let upstream;
    try {
        upstream = await external.client().stream(album.origin, `/api/assets/${assetId}/video/playback`, authQuery(album), { range, owner: member });
    } catch (err) {
        if (!(err instanceof external.FetchError)) throw err;
        if (err.status < 500) throw new PhotoError(err.message, err.status);
        throw new PhotoError(UNREACHABLE, 502, { transient: err.status === 503 });
    }
    const { status, headers, body } = upstream;
    // The viewer may be gone already (the request waited on the server).
    if (res.destroyed || res.writableEnded) { body.destroy(); return; }
    res.on('close', () => body.destroy());
    res.status(status);
    for (const h of VIDEO_HEADERS) if (headers[h]) res.set(h, headers[h]);
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    if (req.method === 'HEAD') { body.destroy(); res.end(); return; }
    // Cut already (its first bytes went over the cap): nothing will end `res`.
    if (body.destroyed) { res.destroy(); return; }
    body.on('error', () => res.destroy()).pipe(res);
}

// For the public follow page (followService.js), which has checked its link
// itself: the trip's albums without a member check.
async function albumsOfTripUnchecked(tripId) {
    const { records } = await driver.executeQuery(
        `MATCH (a:PhotoAlbum)-[:PHOTOS_OF]->(:Trip {id: $tripId}) OPTIONAL MATCH (a)-[:ADDED_BY]->(u:User)
         RETURN a, u.name AS addedBy ORDER BY a.addedOn`,
        { tripId }
    );
    return records.map(albumProps);
}

module.exports = { enabled, externalOn, PhotoError, tripPhotos, addAlbum, removeAlbum, albumForThumbnail, thumbnail, streamVideo, albumsOfTripUnchecked, photosOf, coverOf };
