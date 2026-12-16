// Which addresses a push subscription may point to (2026-12-16): only the
// browsers' own push services. The endpoint comes from the client and the API
// sends requests to it, so anything else would let an account make the server
// call an address of its choosing. Pure rules, tested in tests/push.test.js.
//
// A browser with another push service needs its host adding here; until then
// switching on notifications there is refused.
const EXACT = new Set([
    'fcm.googleapis.com', // Chrome, Edge on Android, Samsung Internet, Brave, …
    'updates.push.services.mozilla.com', // Firefox
]);
const UNDER = [
    '.push.apple.com', // Safari, iOS web apps (web.push.apple.com)
    '.notify.windows.com', // Edge on Windows (a host per region)
];
const MAX_LENGTH = 2048;

function isPushEndpoint(endpoint) {
    if (typeof endpoint !== 'string' || endpoint.length > MAX_LENGTH) return false;
    let url;
    try { url = new URL(endpoint); } catch { return false; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
    return EXACT.has(url.hostname) || UNDER.some(s => url.hostname.endsWith(s));
}

// A subscription as a browser makes it: an allowed endpoint and its two keys.
function isSubscription(s) {
    const key = k => typeof k === 'string' && k.length > 0 && k.length <= 200;
    return isPushEndpoint(s?.endpoint) && key(s.keys?.p256dh) && key(s.keys?.auth);
}

module.exports = { isPushEndpoint, isSubscription };
