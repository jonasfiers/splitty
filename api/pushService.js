const webpush = require('web-push')
const driver = require('./neo4j')
const { isPushEndpoint } = require('./pushHosts')

// How long one send may wait on a silent push service before giving up.
const SEND_TIMEOUT_MS = 10_000
// Devices one account can have subscribed; dead ones are removed on sending.
const MAX_SUBSCRIPTIONS = 20

webpush.setVapidDetails(
    process.env.VAPID_EMAIL,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
)

const pushService = {
    // The caller has checked the subscription (pushHosts.isSubscription).
    // False when the account has too many devices already.
    saveSubscription: async (userId, subscription) => {
        const { records } = await driver.executeQuery(
            `MATCH (u:User {id: $userId})
             WHERE COUNT { (u)-[:HAS_SUBSCRIPTION]->(o:PushSubscription) WHERE o.endpoint <> $endpoint } < $max
             MERGE (u)-[:HAS_SUBSCRIPTION]->(s:PushSubscription {endpoint: $endpoint})
             SET s.keys = $keys, s.active = true
             RETURN s.active AS active`,
            { userId, endpoint: subscription.endpoint, keys: JSON.stringify(subscription.keys), max: MAX_SUBSCRIPTIONS }
        )
        return records.length > 0
    },

    deleteSubscription: async (userId, endpoint) => {
        await driver.executeQuery(
            `MATCH (:User {id: $userId})-[:HAS_SUBSCRIPTION]->(s:PushSubscription {endpoint: $endpoint})
             DETACH DELETE s`,
            { userId, endpoint }
        )
    },

    // Logout: keep the subscription (and the browser's own push registration)
    // around, just stop notifying it, so logging back in on the same device
    // can cheaply turn it back on instead of re-requesting permission.
    disableSubscription: async (userId, endpoint) => {
        await driver.executeQuery(
            `MATCH (:User {id: $userId})-[:HAS_SUBSCRIPTION]->(s:PushSubscription {endpoint: $endpoint})
             SET s.active = false`,
            { userId, endpoint }
        )
    },

    // Login: only re-enables a subscription this user already had — never
    // creates a new link, so a device shared with someone else can't get
    // silently subscribed to a different account this way.
    reactivateSubscription: async (userId, endpoint) => {
        const { summary } = await driver.executeQuery(
            `MATCH (:User {id: $userId})-[:HAS_SUBSCRIPTION]->(s:PushSubscription {endpoint: $endpoint})
             SET s.active = true`,
            { userId, endpoint }
        )
        return summary.counters.updates().propertiesSet > 0
    },

    notifyGroupMembers: async (groupId, excludeUserId, payload) => {
        try {
            const { records: found } = await driver.executeQuery(
                `MATCH (g:Group {id: $groupId})<-[:MEMBER_OF]-(u:User)
                 WHERE u.id <> $excludeUserId
                 MATCH (u)-[:HAS_SUBSCRIPTION]->(s:PushSubscription {active: true})
                 RETURN u.id AS userId, s.endpoint AS endpoint, s.keys AS keys`,
                { groupId, excludeUserId }
            )

            // Checked again here: one stored before the check on saving existed.
            const records = found.filter(r => isPushEndpoint(r.get('endpoint')))
            if (records.length < found.length) console.warn(`[push] skipped ${found.length - records.length} subscription(s) not on a known push service`)
            console.log(`[push] ${records.length} subscription(s) found for group ${groupId}`)
            if (records.length === 0) return

            // Who did it, drawn as their avatar in the notification's picture
            // slot (sw.js): Chrome on Android fills an empty slot with a grey
            // letter, and the app icon is already on the other side.
            const { records: actor } = await driver.executeQuery(
                `MATCH (u:User {id: $excludeUserId}) RETURN u.name AS name, u.avatarColor AS color`,
                { excludeUserId }
            )
            const a = actor[0]
            const avatar = a?.get('name') ? {
                name: a.get('name'),
                color: a.get('color') == null ? null : Number(a.get('color')),
            } : null

            const body = JSON.stringify(avatar ? { ...payload, avatar } : payload)
            // One notification per thing (payload.tag, e.g. an expense id): the
            // push service replaces an undelivered one with the same Topic, and
            // sw.js replaces a shown one with the same tag. A Topic is at most
            // 32 URL-safe characters, which a UUID without its dashes fits exactly.
            const topic = payload.tag ? String(payload.tag).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) : null
            const results = await Promise.allSettled(
                records.map(r => {
                    const sub = { endpoint: r.get('endpoint'), keys: JSON.parse(r.get('keys')) }
                    return webpush.sendNotification(sub, body, {
                        urgency: 'high',
                        TTL: 3600,
                        timeout: SEND_TIMEOUT_MS,
                        ...(topic && { topic })
                    })
                })
            )

            await Promise.all(results.map(async (result, i) => {
                if (result.status === 'rejected') {
                    const err = result.reason
                    if (err?.statusCode === 410 || err?.statusCode === 404 || err?.statusCode === 403) {
                        const endpoint = records[i].get('endpoint')
                        console.log(`[push] removing stale subscription: ${endpoint}`)
                        await driver.executeQuery(
                            `MATCH (s:PushSubscription {endpoint: $endpoint}) DETACH DELETE s`,
                            { endpoint }
                        )
                    } else {
                        console.error(`[push] failed for user ${records[i].get('userId')}:`, err?.message)
                    }
                }
            }))
        } catch (err) {
            console.error('[push] notifyGroupMembers error:', err.message)
        }
    }
}

module.exports = pushService
