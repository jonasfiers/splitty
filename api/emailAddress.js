// Email addresses as users type them (sign-up, email change). One source of truth for both routes.
// Stored and compared lowercase.
const normEmail = e => (typeof e === 'string' ? e.trim().toLowerCase() : '');

// Still loose on purpose (one @, something on both sides, a dot in the domain; the verification mail is the real
// check), but no whitespace and no control, format or unassigned characters (\p{C}) anywhere. Mail libraries
// disagree on what such characters mean: nodemailer up to 10.6.8 dropped one and joined the domain across it, so
// "victim@example.com<U+0000>.attacker.net" was mailed to example.com.attacker.net (GHSA-x4pp-6hmm-9gm8, 2026-12-21).
// Letters from any script stay allowed.
const EMAIL_RE = /^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u;
const isEmail = e => typeof e === 'string' && e.length <= 254 && EMAIL_RE.test(e);

module.exports = { normEmail, isEmail };
