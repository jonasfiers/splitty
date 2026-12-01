#!/usr/bin/env node
// create-trip.js: turn a trip plan (JSON) into a Splitty trip. (2026-12-01)
//
// Runs INSIDE the API's app dir on CT116 (QA) or CT104 (prod), where it finds
// dotenv, jsonwebtoken and neo4j-driver, and /etc/splitty-api.env. It signs a
// 15-minute session token for the plan's user (never printed) and creates the
// trip and its items through the local API, so every check the app does applies.
// Normally started by plan-trip.sh from devbox, not by hand.
//
//   node create-trip.js --check plan.json   validate only (needs no packages)
//   node create-trip.js plan.json           create the trip
//
// Plan format: see README.md next to this file. Days count from 1 (the start
// date); a place used by several items becomes one pin.
const fs = require('fs');

const KINDS = ['stay', 'transport', 'activity'];
const MODES = ['flight', 'train', 'car', 'bus', 'ferry', 'other'];
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;

function addDays(ymd, n) {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

// Returns { trip, items } with real dates, or throws listing every problem.
function resolvePlan(plan) {
    const errs = [];
    if (!plan.title) errs.push('title is missing');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(plan.startDate || '')) errs.push('startDate must be YYYY-MM-DD');
    if (!plan.user) errs.push('user (email or user-id prefix) is missing');
    if (!plan.group) errs.push('group (group-id prefix) is missing');
    const places = {};
    for (const [key, p] of Object.entries(plan.places || {})) {
        const [name, lat, lon] = Array.isArray(p) ? p : [p.name, p.lat, p.lon];
        if (!name || typeof lat !== 'number' || typeof lon !== 'number' || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
            errs.push(`place ${key}: needs a name and numeric lat/lon`);
        }
        places[key] = { name, lat, lon, address: (!Array.isArray(p) && p.address) || '' };
    }
    let lastDay = 1;
    const items = (plan.items || []).map((it, n) => {
        const at = `item ${n + 1} (${it.title || 'untitled'})`;
        if (!KINDS.includes(it.kind)) errs.push(`${at}: kind must be one of ${KINDS.join(', ')}`);
        if (!it.title) errs.push(`${at}: title is missing`);
        if (!Number.isInteger(it.day) || it.day < 1) errs.push(`${at}: day must be 1 or more`);
        if (it.time && !HM.test(it.time)) errs.push(`${at}: time must be HH:MM`);
        if (it.endTime && !HM.test(it.endTime)) errs.push(`${at}: endTime must be HH:MM`);
        const endDay = it.endDay ?? (it.endTime ? it.day : null);
        if (endDay != null && endDay < it.day) errs.push(`${at}: ends before it starts`);
        if (it.kind === 'transport') {
            if (!MODES.includes(it.mode)) errs.push(`${at}: mode must be one of ${MODES.join(', ')}`);
            for (const s of ['from', 'to']) if (it[s] && !places[it[s]]) errs.push(`${at}: unknown place ${it[s]}`);
        } else if (it.place && !places[it.place]) errs.push(`${at}: unknown place ${it.place}`);
        lastDay = Math.max(lastDay, endDay ?? it.day);
        const date = d => addDays(plan.startDate, d - 1);
        return {
            kind: it.kind, title: it.title, notes: it.notes || '', url: it.url || '',
            mode: it.mode, carrier: it.carrier || '', number: it.number || '',
            start: it.time ? `${date(it.day)}T${it.time}` : date(it.day),
            end: endDay == null ? null : (it.endTime ? `${date(endDay)}T${it.endTime}` : date(endDay)),
            place: it.place, from: it.from, to: it.to,
        };
    });
    if (items.length === 0) errs.push('no items');
    if (errs.length) throw new Error(`plan has problems:\n  - ${errs.join('\n  - ')}`);
    const endDate = plan.endDate || addDays(plan.startDate, lastDay - 1);
    return { trip: { title: plan.title, startDate: plan.startDate, endDate, notes: plan.notes || '', icon: plan.icon || '' }, items, places };
}

async function create(plan, resolved) {
    require('dotenv').config({ path: '/etc/splitty-api.env', quiet: true });
    const neo4j = require('neo4j-driver');
    const jwt = require('jsonwebtoken');
    const API = process.env.SPLITTY_API || 'http://127.0.0.1:3000';

    const d = neo4j.driver(process.env.NEO4J_URI, neo4j.auth.basic(process.env.NEO4J_USER, process.env.NEO4J_PASSWORD));
    let records;
    try {
        ({ records } = await d.executeQuery(
            `MATCH (u:User)-[:MEMBER_OF]->(g:Group)
             WHERE (u.email = $user OR u.id STARTS WITH $user) AND g.id STARTS WITH $group
             RETURN u, g.id AS gid`,
            { user: plan.user, group: plan.group }));
    } finally {
        await d.close();
    }
    if (records.length !== 1) throw new Error(`user/group matched ${records.length} pairs (want exactly 1); is the user a member of that group?`);
    const u = records[0].get('u').properties;
    const groupId = records[0].get('gid');
    const token = jwt.sign(
        { id: u.id, email: u.email, name: u.name, avatarColor: u.avatarColor ?? null, avatarEmoji: u.avatarEmoji ?? null },
        process.env.JWT_SECRET, { expiresIn: '15m' });

    const call = async (method, path, body) => {
        const r = await fetch(API + path, {
            method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: body && JSON.stringify(body),
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${j.error || ''}`);
        return j;
    };

    const made = await call('POST', '/trips', { groupId, ...resolved.trip });
    const tripId = made.trip?.id ?? made.id ?? made.tripId;
    if (!tripId) throw new Error('the API returned no trip id');
    const ids = {}; // place key -> Place id: the second use of a place points at the same pin
    const ref = k => (ids[k] ? { id: ids[k] } : { ...resolved.places[k] });
    try {
        for (const it of resolved.items) {
            const body = { ...it };
            for (const s of ['place', 'from', 'to']) body[s] = it[s] ? ref(it[s]) : null;
            const res = await call('POST', `/trips/${tripId}/items`, body);
            const itemId = res.item?.id ?? res.id ?? res.itemId;
            const got = await call('GET', `/trips/items/${itemId}`);
            for (const s of ['place', 'from', 'to']) if (it[s] && got.item?.[s]) ids[it[s]] = got.item[s].id;
        }
    } catch (err) {
        await call('DELETE', `/trips/${tripId}`).catch(() => {});
        throw new Error(`${err.message} (the half-made trip was deleted)`);
    }
    console.log(`created trip ${tripId}: "${resolved.trip.title}", ${resolved.trip.startDate} .. ${resolved.trip.endDate}, ` +
        `${resolved.items.length} items, ${Object.keys(ids).length} places`);
}

(async () => {
    const args = process.argv.slice(2);
    const check = args[0] === '--check';
    const file = check ? args[1] : args[0];
    if (!file) { console.error('usage: create-trip.js [--check] plan.json'); process.exit(2); }
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    const resolved = resolvePlan(plan);
    const counts = KINDS.map(k => `${resolved.items.filter(i => i.kind === k).length} ${k}`).join(', ');
    const used = new Set(resolved.items.flatMap(i => [i.place, i.from, i.to]).filter(Boolean));
    const unused = Object.keys(resolved.places).filter(k => !used.has(k));
    if (unused.length) console.log(`note: places no item uses (they will not be created): ${unused.join(', ')}`);
    if (check) {
        console.log(`plan OK: "${resolved.trip.title}", ${resolved.trip.startDate} .. ${resolved.trip.endDate}, ${counts}, ${Object.keys(resolved.places).length} places`);
        return;
    }
    await create(plan, resolved);
})().catch(e => { console.error(e.message); process.exit(1); });
