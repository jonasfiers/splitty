// What a follow link shows, as pure rules (followService.js uses them; tested
// without a database in tests/follow.test.js).

const PHOTO_MODES = ['all', 'favourites', 'none'];
// Stored as a word; older links have true (all) or false (none).
const photoMode = v => (v === true ? 'all' : PHOTO_MODES.includes(v) ? v : 'none');
const dayOf = m => (m ? String(m).slice(0, 10) : '');

// The photos a link shows, in time order: up to today, all or the starred
// ones. `favourite` itself is not passed on.
function pickPhotos(photos, mode, today) {
    if (mode === 'none') return [];
    return photos
        .filter(p => p.at && dayOf(p.at) <= today && (mode === 'all' || p.favourite))
        .map(({ favourite, ...p }) => p) // eslint-disable-line no-unused-vars
        .sort((a, b) => a.at.localeCompare(b.at));
}

// Great-circle distance in km.
const km = (a, b) => {
    const rad = d => (d * Math.PI) / 180;
    const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(h));
};

// The stays someone is in on `today` (check-in day to check-out day).
const staysNow = (items, today) => items.filter(i => i.kind === 'stay' && i.placeId && dayOf(i.start)
    && dayOf(i.start) <= today && (dayOf(i.end) || dayOf(i.start)) >= today);

// Was the photo taken at an activity the link shows: at its place, while it
// was on (two hours when it has no end)? `activities`: [{ lat, lon, start, end }].
const AT_ACTIVITY_KM = 0.5;
const minutes = m => { const t = Date.parse(`${String(m).slice(0, 16)}Z`); return Number.isNaN(t) ? null : t / 60_000; };
const timed = m => /T\d\d:\d\d/.test(m ?? '');
function atActivity(photo, activities) {
    if (!timed(photo.at)) return false;
    const at = minutes(photo.at);
    return activities.some(a => a.lat != null && a.lon != null && timed(a.start)
        && at >= minutes(a.start) && at <= (timed(a.end) ? minutes(a.end) : minutes(a.start) + 120)
        && km(photo, a) <= AT_ACTIVITY_KM);
}

// Photos taken around the stay someone is in now go on that stay's rounded
// pin: their exact spots would show where they sleep tonight. Once checked out
// the photos are back where they were taken. Photos of an activity stay exact:
// its place is on the map anyway.
//
// `pins`: the rounded pins of staysNow. Measured from the pin the link shows,
// not from the stay itself, so the gap this leaves in the photos on the map
// is centred on what is public already. The pin is at most 1.6 km from the
// stay (rounded to 0.02°), so 2 km always covers the stay and 400 m around it.
const NEAR_STAY_KM = 2;
function hideNearStays(photo, pins, activities = []) {
    if (!photo) return photo;
    if (photo.lat == null || photo.lon == null) return { ...photo, lat: null, lon: null }; // half a position is no use, but tells
    let nearest = null, least = NEAR_STAY_KM;
    for (const pin of pins) {
        if (pin.lat == null || pin.lon == null) continue;
        const d = km(photo, pin);
        if (d <= least) { nearest = pin; least = d; }
    }
    return nearest && !atActivity(photo, activities) ? { ...photo, lat: nearest.lat, lon: nearest.lon } : photo;
}

// "22 days · 9 towns · 3,100 km · 412 photos": days so far (all of them once
// it has ended), the towns slept in, the journeys' straight-line distance
// (from exact places; only the total leaves the server), and the photos.
function summarize({ startDate, endDate, today, items, placeById, towns, photoCount }) {
    const last = endDate && endDate < today ? endDate : today;
    const days = startDate && startDate <= last
        ? Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000) + 1
        : 0;
    let distance = 0;
    for (const i of items) {
        if (i.kind !== 'transport') continue;
        const a = placeById.get(i.fromPlaceId), b = placeById.get(i.toPlaceId);
        if (a?.lat != null && b?.lat != null) distance += km(a, b);
    }
    return { days, towns: new Set(towns).size, km: Math.round(distance / 10) * 10, photos: photoCount };
}

// The trip's cover: the cover photo chosen in Immich for the first album that
// has one, up to today; shown even when the link has only favourites (it was
// picked on purpose), never when it has no photos. Null: none (the page then
// uses the first photo). `albums`: [{ cover (asset id), photos }] in order.
function pickCover(albums, mode, today) {
    if (mode === 'none') return null;
    for (const { cover, photos } of albums) {
        const p = cover && photos.find(x => x.id === cover);
        if (p && p.at && dayOf(p.at) <= today) {
            const { favourite, ...shown } = p; // eslint-disable-line no-unused-vars
            return shown;
        }
    }
    return null;
}

module.exports = { PHOTO_MODES, photoMode, pickPhotos, pickCover, staysNow, hideNearStays, summarize };
