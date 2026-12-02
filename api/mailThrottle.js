// Caps on the account mail anyone can trigger without signing in (2026-12-02):
// sign-up, "an account exists", verification and password-reset mail.
//
// The auth rate limit is per IP, so someone with many IPs could still flood
// one inbox, or burn Splitty's sending quota at the mail provider. So each
// address gets a few such mails an hour, whatever asks for them, and the
// "someone signed up" notice to the admin a few dozen. Past a cap the mail is
// skipped silently: the HTTP answer stays the same, so it reveals nothing.
// In memory, like the rate limiter: one API process, and a restart only
// hands out a fresh hour.
const HOUR = 60 * 60 * 1000;
const PER_ADDRESS = 5;
const SIGNUP_NOTICES = 30;
const MAX_KEYS = 50_000; // past it the oldest addresses are forgotten first

const sent = new Map(); // key -> timestamps within the last hour

function allow(key, cap, now = Date.now()) {
    const recent = (sent.get(key) || []).filter(t => now - t < HOUR);
    if (recent.length >= cap) {
        sent.set(key, recent);
        return false;
    }
    recent.push(now);
    sent.delete(key); // re-insert: the Map keeps the most recently used last
    sent.set(key, recent);
    while (sent.size > MAX_KEYS) sent.delete(sent.keys().next().value);
    return true;
}

module.exports = {
    // One more mail to this (normalised) address?
    toAddress: address => allow(`to:${address}`, PER_ADDRESS),
    // One more "new sign-up" notice to the admin?
    signupNotice: () => allow('signup-notice', SIGNUP_NOTICES),
    PER_ADDRESS,
};
