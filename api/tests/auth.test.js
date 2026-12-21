// Accounts and sessions (2026-11-20): signing up, verifying, signing in,
// resetting and changing a password, changing the email address. Mail is
// read from the tests' own mail catcher (mailbox.js), as a user would.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const crypto = require('node:crypto');
const { setup, stopApi, restartApi, client, run, mailbox, testSecret } = require('./helpers');

before(setup);
after(stopApi);

let n = 0;
const address = name => `${name}-${Date.now()}-${++n}@example.test`;
const PASSWORD = 'correct horse battery';
const hash = t => crypto.createHash('sha256').update(t).digest('hex');

// Signs up and verifies through the mailed link; returns { email, token, api }.
async function signUp(name) {
    const email = address(name);
    const anon = client(null);
    const res = await anon.post('/auth/register', { name, email, password: PASSWORD });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const mail = await mailbox.waitFor(email, /Verify your Splitty email/);
    const verified = await anon.post('/auth/verify-email', { token: mailbox.tokenIn(mail, 'verify-email'), password: PASSWORD });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const login = await anon.post('/auth/login', { email, password: PASSWORD });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    return { email, token: login.body.token, api: client(login.body.token) };
}

test('sign up, verify through the mailed link, sign in', async () => {
    const email = address('Ann');
    const anon = client(null);
    assert.equal((await anon.post('/auth/register', { name: 'Ann', email, password: PASSWORD })).status, 201);
    const early = await anon.post('/auth/login', { email, password: PASSWORD });
    assert.equal(early.status, 403, 'no sign-in before the address is verified');
    assert.equal(early.body.code, 'EMAIL_NOT_VERIFIED');
    const mail = await mailbox.waitFor(email, /Verify your Splitty email/);
    const token = mailbox.tokenIn(mail, 'verify-email');
    const verified = await anon.post('/auth/verify-email', { token, password: PASSWORD });
    assert.equal(verified.status, 200);
    assert.equal((await client(verified.body.token).get('/groups')).status, 200, 'verifying signs you in');
    assert.equal((await anon.post('/auth/verify-email', { token, password: PASSWORD })).status, 400, 'a verification link works once');
    const login = await anon.post('/auth/login', { email: email.toUpperCase(), password: PASSWORD });
    assert.equal(login.status, 200, 'addresses are case-insensitive');
    assert.equal((await client(login.body.token).get('/groups')).status, 200);
});

test('signing up with an address that has an account says nothing, changes nothing, and tells the owner', async () => {
    const ann = await signUp('Ann');
    const sent = mailbox.to(ann.email).length;
    const again = await client(null).post('/auth/register', { name: 'Mallory', email: ann.email, password: 'another password!' });
    assert.equal(again.status, 201, 'the same answer as a new sign-up');
    assert.deepEqual(again.body, { success: true, verificationPending: true });
    await mailbox.waitFor(ann.email, /^Your Splitty account$/, sent);
    const { records } = await run('MATCH (u:User {email: $e}) RETURN u.name AS name', { e: ann.email.toLowerCase() });
    assert.deepEqual(records.map(r => r.get('name')), ['Ann'], 'still one account, unchanged');
    assert.equal((await client(null).post('/auth/login', { email: ann.email, password: 'another password!' })).status, 401);
    assert.equal((await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).status, 200);
});

test('a wrong password and an unknown address get the same answer', async () => {
    const ann = await signUp('Ann');
    const wrong = await client(null).post('/auth/login', { email: ann.email, password: 'not my password' });
    const unknown = await client(null).post('/auth/login', { email: address('nobody'), password: 'not my password' });
    assert.equal(wrong.status, 401);
    assert.deepEqual(wrong, unknown);
});

test('sign-up refuses a short password, a bad address and a missing name', async () => {
    const anon = client(null);
    for (const body of [
        { name: 'Ann', email: address('a'), password: 'short' },
        { name: 'Ann', email: 'not-an-address', password: PASSWORD },
        { name: '', email: address('a'), password: PASSWORD },
        { name: 'Ann', email: address('a'), password: 'x'.repeat(129) },
    ]) {
        const res = await anon.post('/auth/register', body);
        assert.equal(res.status, 400, JSON.stringify(body));
    }
});

test('password reset: an unknown address gets the same answer and no mail', async () => {
    const email = address('nobody');
    const res = await client(null).post('/auth/forgot-password', { email });
    assert.equal(res.status, 200);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(mailbox.to(email).length, 0);
});

test('password reset signs out every device; the link works once; older links stop working', async () => {
    const ann = await signUp('Ann');
    const otherDevice = (await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).body.token;
    const anon = client(null);
    let sent = mailbox.to(ann.email).length;
    await anon.post('/auth/forgot-password', { email: ann.email });
    const first = mailbox.tokenIn(await mailbox.waitFor(ann.email, /Reset your Splitty password/, sent), 'reset-password');
    sent = mailbox.to(ann.email).length;
    await anon.post('/auth/forgot-password', { email: ann.email });
    const second = mailbox.tokenIn(await mailbox.waitFor(ann.email, /Reset your Splitty password/, sent), 'reset-password');
    assert.notEqual(first, second);
    assert.equal((await anon.post('/auth/reset-password', { token: first, password: 'new password 1' })).status, 400, 'an older link stops working once a newer one is sent');

    await new Promise(r => setTimeout(r, 1100)); // sessions are cut off by the second
    const reset = await anon.post('/auth/reset-password', { token: second, password: 'new password 2' });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal((await anon.post('/auth/reset-password', { token: second, password: 'new password 3' })).status, 400, 'used once');
    assert.equal((await ann.api.get('/groups')).status, 401, 'this device is signed out');
    assert.equal((await client(otherDevice).get('/groups')).status, 401, 'and every other one');
    assert.equal((await anon.post('/auth/login', { email: ann.email, password: PASSWORD })).status, 401, 'the old password is gone');
    const login = await anon.post('/auth/login', { email: ann.email, password: 'new password 2' });
    assert.equal(login.status, 200);
    assert.equal((await client(login.body.token).get('/groups')).status, 200);
});

test('an expired or made-up reset link is refused', async () => {
    const ann = await signUp('Ann');
    const sent = mailbox.to(ann.email).length;
    await client(null).post('/auth/forgot-password', { email: ann.email });
    const token = mailbox.tokenIn(await mailbox.waitFor(ann.email, /Reset your Splitty password/, sent), 'reset-password');
    await run('MATCH (t:Token:Password {tokenHash: $h}) SET t.expiresAt = datetime() - duration("PT1M")', { h: hash(token) });
    assert.equal((await client(null).post('/auth/reset-password', { token, password: 'new password!' })).status, 400);
    assert.equal((await client(null).post('/auth/reset-password', { token: 'a'.repeat(64), password: 'new password!' })).status, 400);
    assert.equal((await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).status, 200, 'the password is unchanged');
});

test('changing the password needs the current one, and signs out the other devices', async () => {
    const ann = await signUp('Ann');
    const otherDevice = (await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).body.token;
    const wrong = await ann.api.post('/auth/change-password', { currentPassword: 'not it', newPassword: 'brand new password' });
    assert.equal(wrong.status, 401);
    await new Promise(r => setTimeout(r, 1100));
    const res = await ann.api.post('/auth/change-password', { currentPassword: PASSWORD, newPassword: 'brand new password' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await client(res.body.token).get('/groups')).status, 200, 'this device carries on with its new session');
    assert.equal((await client(otherDevice).get('/groups')).status, 401, 'other devices are signed out');
});

// Addresses that mail libraries read differently (nodemailer GHSA-x4pp-6hmm-9gm8, GHSA-88gx-fmgj-xx9h, 2026-12-21):
// a control or invisible character, a bare line break, or a second address. Refused, and nothing is mailed.
const TRICK_ADDRESSES = [
    'victim@example.com\u0000.attacker.net',
    'victim@example.com\u0001.attacker.net',
    'vic\u200btim@example.com',
    'victim@example.com\r\n.attacker.net',
    'victim@example.com\\@attacker.net',
    '<a@attacker.net> <@example.com',
    'Name <a@attacker.net><b@example.com>',
];

test('sign-up and email change refuse addresses mail libraries read differently, and send nothing', async () => {
    const anon = client(null);
    for (const email of TRICK_ADDRESSES) {
        const res = await anon.post('/auth/register', { name: 'Mallory', email, password: PASSWORD });
        assert.equal(res.status, 400, JSON.stringify(email));
    }
    const ann = await signUp('Ann');
    const annId = (await ann.api.get('/dash/profile')).body.profile.id;
    for (const email of TRICK_ADDRESSES) {
        const res = await ann.api.put(`/users/${annId}`, { email });
        assert.equal(res.status, 400, JSON.stringify(email));
    }
    assert.equal((await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).status, 200, 'the address is unchanged');
    assert.equal(mailbox.all().filter(m => m.to.some(r => /attacker\.net/.test(r || ''))).length, 0, 'no mail to the attacker domain');
    const fine = await client(null).post('/auth/register', { name: 'José', email: `josé-${Date.now()}@exämple.test`, password: PASSWORD });
    assert.equal(fine.status, 201, 'letters from other scripts are still fine');
});

test('a new email address only counts once confirmed from that address, and can not take someone else\'s', async () => {
    const ann = await signUp('Ann');
    const bob = await signUp('Bob');
    const taken = await ann.api.put(`/users/${(await ann.api.get('/dash/profile')).body.profile.id}`, { email: bob.email });
    assert.equal(taken.status, 400, 'an address in use by another account');
    const annId = (await ann.api.get('/dash/profile')).body.profile.id;
    const fresh = address('ann-new');
    const res = await ann.api.put(`/users/${annId}`, { email: fresh });
    assert.equal(res.status, 200);
    assert.equal(res.body.emailChangePending, true);
    assert.equal((await client(null).post('/auth/login', { email: fresh, password: PASSWORD })).status, 401, 'not yet');
    const mail = await mailbox.waitFor(fresh, /Confirm your new Splitty email/);
    const done = await client(null).get(`/auth/verify-email-change?token=${mailbox.tokenIn(mail, 'verify-email-change')}`);
    assert.equal(done.status, 200);
    assert.equal((await client(null).post('/auth/login', { email: fresh, password: PASSWORD })).status, 200);
    assert.equal((await client(null).post('/auth/login', { email: ann.email, password: PASSWORD })).status, 401, 'the old address no longer signs in');
    const other = await bob.api.put(`/users/${annId}`, { name: 'Hacked' });
    assert.equal(other.status, 403, "nobody edits someone else's profile");
});

test('sessions: a forged, expired or unsigned token is refused', async () => {
    const ann = await signUp('Ann');
    const { id } = jwt.decode(ann.token);
    const forged = jwt.sign({ id, email: ann.email }, 'guessed-secret');
    const expired = jwt.sign({ id, email: ann.email, exp: Math.floor(Date.now() / 1000) - 60 }, testSecret());
    const unsigned = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${Buffer.from(JSON.stringify({ id, email: ann.email })).toString('base64url')}.`;
    for (const token of [forged, expired, unsigned, 'garbage']) {
        assert.equal((await client(token).get('/groups')).status, 401, token.slice(0, 30));
    }
});

test('sign-in attempts are limited per address', async () => {
    const ip = '10.250.250.250';
    const anon = client(null, { ip });
    const statuses = [];
    for (let i = 0; i < 32; i++) statuses.push((await anon.post('/auth/login', { email: address('x'), password: 'guess' })).status);
    assert.equal(statuses[0], 401);
    assert.equal(statuses[31], 429, `statuses: ${statuses.join(',')}`);
    assert.equal((await client(null).post('/auth/login', { email: address('x'), password: 'guess' })).status, 401, 'another address is not affected');
});

test('the database holds only hashes of mailed links, never the links themselves', async () => {
    const ann = await signUp('Ann');
    const sent = mailbox.to(ann.email).length;
    await client(null).post('/auth/forgot-password', { email: ann.email });
    const token = mailbox.tokenIn(await mailbox.waitFor(ann.email, /Reset your Splitty password/, sent), 'reset-password');
    const { records } = await run('MATCH (t:Token) RETURN properties(t) AS p');
    const stored = JSON.stringify(records.map(r => r.get('p')));
    assert.ok(!stored.includes(token), 'the token itself is not stored');
    assert.ok(stored.includes(hash(token)), 'its hash is');
    assert.ok(records.every(r => r.get('p').token === undefined), 'no token in plain text, of any kind');
});

test('a link mailed before tokens were hashed still works after the API restarts', async () => {
    const ann = await signUp('Ann');
    const sent = mailbox.to(ann.email).length;
    await client(null).post('/auth/forgot-password', { email: ann.email });
    const token = mailbox.tokenIn(await mailbox.waitFor(ann.email, /Reset your Splitty password/, sent), 'reset-password');
    // Put it back the way the old code stored it.
    await run('MATCH (t:Token:Password {tokenHash: $h}) SET t.token = $token REMOVE t.tokenHash', { h: hash(token), token });
    await restartApi();
    const { records } = await run('MATCH (t:Token:Password {userId: $id}) RETURN t.token AS plain, t.tokenHash AS h', { id: jwt.decode(ann.token).id });
    assert.equal(records[0].get('plain'), null, 'converted on start');
    assert.equal(records[0].get('h'), hash(token));
    const reset = await client(null).post('/auth/reset-password', { token, password: 'after the upgrade' });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
});

// ── 2026-12-02: the "20 ways to hack a vibe-coded app" check ──

test('account pre-hijacking: an account someone else signed up with your address never gets their password', async () => {
    const email = address('victim');
    const anon = client(null);
    // Mallory signs up with the victim's address and her own password.
    assert.equal((await anon.post('/auth/register', { name: 'Mallory', email, password: 'mallory knows this' })).status, 201);
    const mail = await mailbox.waitFor(email, /Verify your Splitty email/);
    const token = mailbox.tokenIn(mail, 'verify-email');
    // The victim clicks the link: without Mallory's password it does nothing.
    const wrong = await anon.post('/auth/verify-email', { token, password: PASSWORD });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.code, 'WRONG_PASSWORD');
    assert.equal((await anon.post('/auth/login', { email, password: 'mallory knows this' })).status, 403, 'still unverified: Mallory can not sign in');
    // The victim takes the account over with a reset, which verifies the address.
    let sent = mailbox.to(email).length;
    await anon.post('/auth/forgot-password', { email });
    const reset = mailbox.tokenIn(await mailbox.waitFor(email, /Reset your Splitty password/, sent), 'reset-password');
    assert.equal((await anon.post('/auth/reset-password', { token: reset, password: PASSWORD })).status, 200);
    assert.equal((await anon.post('/auth/login', { email, password: PASSWORD })).status, 200, 'the owner is in');
    assert.equal((await anon.post('/auth/login', { email, password: 'mallory knows this' })).status, 401, 'Mallory is not');
    assert.equal((await anon.post('/auth/verify-email', { token, password: 'mallory knows this' })).status, 401, 'nor through the old link');
});

test('a passkey-only account and an unknown address get the same sign-in answer', async () => {
    const ann = await signUp('Ann');
    await run('MATCH (u:User {email: $e}) REMOVE u.password', { e: ann.email.toLowerCase() });
    const passkeyOnly = await client(null).post('/auth/login', { email: ann.email, password: 'a guess' });
    const unknown = await client(null).post('/auth/login', { email: address('nobody'), password: 'a guess' });
    assert.equal(passkeyOnly.status, 401);
    assert.deepEqual(passkeyOnly, unknown);
});

test('mail anyone can trigger is capped per address', async () => {
    const ann = await signUp('Ann'); // 1 mail: the verification
    const sent = mailbox.to(ann.email).length;
    for (let i = 0; i < 8; i++) {
        const res = await client(null, { ip: `10.251.0.${i + 1}` }).post('/auth/forgot-password', { email: ann.email });
        assert.equal(res.status, 200, 'the same answer, capped or not');
    }
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(mailbox.to(ann.email).length - sent, 4, 'five an hour per address, the verification included');
});
