// The lookups behind "Ask Splitty" (2026-12-17): balances, totals and lists of
// expenses. Each takes the user's id first and only ever reads the groups that
// user is a member of, whatever ids it is given, so each can be used on its own
// (by a route, or later as a tool for a model). Amounts are minor units; money
// in different group currencies is never added up or compared.
const driver = require('./neo4j');
const { dashService } = require('./dashService');
const { settlePlan, between } = require('./settlePlan');

// BALANCE — what the user settles with each person (or with `personId`), per
// group (or only in `groupId`), as Settle up and the Friends page have it:
// net > 0 when they pay the user. Only people with something open, unless one
// was asked for.
async function balance(userId, { personId, groupId } = {}) {
    const { friends } = await dashService.getFriends(userId);
    return friends
        .filter(f => !personId || f.id === personId)
        .map(f => ({
            id: f.id,
            name: f.name,
            groups: f.groups
                .filter(g => !groupId || g.id === groupId)
                .map(g => ({ id: g.id, title: g.title, iso: g.iso, net: between(settlePlan(g.members), userId, f.id) }))
                .filter(g => g.net !== 0),
        }))
        .filter(f => f.groups.length || personId);
}

// The expenses matching the filters (no settlements or transfers), each with
// its amount in the group's currency: `base` the whole expense, `share` the
// part of `shareOf` (a user id), when given: only expenses they share in.
// `text`: the descriptions holding all its words, or else any of them.
// The payer's own share is never stored: it is what the others leave.
async function matching(userId, { groupId, categoryId, text, paidBy, shareOf, from, to } = {}) {
    const { records } = await driver.executeQuery(
        `MATCH (:User {id: $userId})-[:MEMBER_OF]->(g:Group)-[:EXPRESSED_IN]->(gc:Currency)
        WHERE $groupId IS NULL OR g.id = $groupId
        MATCH (e:Expense)-[:BALANCE_IN]->(g)
        WHERE NOT e:Settlement AND NOT e:Transfer
          AND ($from IS NULL OR e.date >= $from) AND ($to IS NULL OR e.date <= $to)
          AND ($text IS NULL OR any(w IN $text WHERE toLower(e.description) CONTAINS w))
          AND ($categoryId IS NULL OR EXISTS { (e)-[:IN_CATEGORY]->(:Category)-[:CHILD_OF*0..]->(:Category {id: $categoryId}) })
          AND ($paidBy IS NULL OR EXISTS { (:User {id: $paidBy})-[:PAID]->(e) })
        WITH g, gc, e,
             head([(p:User)-[:PAID]->(e) | p]) AS payer,
             head([(e)-[:EXPRESSED_IN]->(c:Currency) | c.iso]) AS iso,
             head([(e)-[:IN_CATEGORY]->(c:Category) | c.name]) AS category,
             reduce(s = 0, x IN [(e)-[o:OWED_BY]->(:User) | o.amount] | s + x) AS owed,
             head([(e)-[o:OWED_BY]->(:User {id: $shareOf}) | o.amount]) AS own
        RETURN e.id AS id, e.description AS description, e.date AS date, e.amount AS amount, iso, category,
               g.id AS groupId, g.title AS groupTitle, gc.iso AS groupIso, payer.id AS paidById, payer.name AS paidByName,
               coalesce(e.amountBase, e.amount * coalesce(e.rateSnapshot, 1)) AS base,
               CASE WHEN $shareOf IS NULL THEN null
                    WHEN own IS NOT NULL THEN own
                    WHEN payer.id = $shareOf THEN e.amount - owed
                    ELSE 0 END * coalesce(e.rateSnapshot, 1) AS share
        ORDER BY date DESC, id`,
        {
            userId, groupId: groupId ?? null, categoryId: categoryId ?? null, text: text ? text.toLowerCase().split(/\s+/) : null,
            paidBy: paidBy ?? null, shareOf: shareOf ?? null, from: from ?? null, to: to ?? null,
        },
    );
    const rows = records
        .map(r => {
            const num = k => (r.get(k) == null ? null : Math.round(Number(r.get(k))));
            return {
                id: r.get('id'), description: r.get('description'), date: r.get('date'),
                amount: num('amount'), iso: r.get('iso'), category: r.get('category'),
                groupId: r.get('groupId'), groupTitle: r.get('groupTitle'), groupIso: r.get('groupIso'),
                paidById: r.get('paidById'), paidByName: r.get('paidByName'),
                base: num('base'), share: num('share'),
            };
        })
        .filter(e => !shareOf || e.share > 0);
    const wanted = text?.toLowerCase().split(/\s+/) ?? [];
    const all = rows.filter(e => wanted.every(w => e.description.toLowerCase().includes(w)));
    return all.length ? all : rows;
}

// What an expense counts for: the asked person's share, else all of it.
const counted = e => e.share ?? e.base;
const perCurrency = rows => Map.groupBy(rows, e => e.groupIso);

const sum = rows => rows.reduce((a, e) => a + counted(e), 0);

// SPENDING — the total per group currency, most money first, with how many
// expenses it is and the three largest categories in it.
async function spending(userId, filters) {
    return [...perCurrency(await matching(userId, filters))]
        .map(([iso, rows]) => ({
            iso,
            total: sum(rows),
            count: rows.length,
            categories: [...Map.groupBy(rows, e => e.category ?? 'Uncategorized')]
                .map(([name, list]) => ({ name, total: sum(list) }))
                .sort((a, b) => b.total - a.total).slice(0, 3),
        }))
        .sort((a, b) => b.total - a.total);
}

// FIND — the first `count` expenses in the order asked. "Largest" and
// "smallest" hold within one currency: with groups in several, the first
// `count` of each. With how many matched in all, and their total.
async function find(userId, { sort = 'newest', count = 5, ...filters } = {}) {
    const rows = await matching(userId, filters);
    let list;
    if (sort === 'largest' || sort === 'smallest') {
        const way = sort === 'largest' ? -1 : 1;
        list = [...perCurrency(rows).values()].flatMap(g => g.sort((a, b) => way * (counted(a) - counted(b))).slice(0, count));
    } else {
        list = (sort === 'oldest' ? rows.reverse() : rows).slice(0, count);
    }
    const totals = [...perCurrency(rows)].map(([iso, g]) => ({ iso, total: sum(g) })).sort((a, b) => b.total - a.total);
    return { found: rows.length, totals, expenses: list };
}

module.exports = { balance, spending, find };
