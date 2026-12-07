# Splitty

Splitwise, but the balances are a graph. A self-hosted expense-splitting app where debts aren't stored directly between people — they're derived from `PAID` and `OWED_BY` relationships on `Expense` nodes in Neo4j.

Built mostly as an excuse to get properly hands-on with graph data modeling.

**Live:** [splitty.jonasfiers.eu](https://splitty.jonasfiers.eu)

<p>
<img src="docs/screenshots/cabin.webp" width="240" alt="A group, Cabin weekend: you're owed €53.93 from Mila and Theo, with the list of expenses"> <img src="docs/screenshots/expense.webp" width="240" alt="A €96 expense paid by Sam: Theo owes €40, Mila €32, Sam's own share €24">
</p>
<p><em>A group and one of its expenses.</em></p>
<p>
<img src="docs/screenshots/trip.webp" width="240" alt="A trip, Italy by train: the day-by-day plan with that day's photos"> <img src="docs/screenshots/map.webp" width="240" alt="The same trip on a map of Italy, towns joined by the route"> <img src="docs/screenshots/item.webp" width="240" alt="A Milan–Venice train booking, paid for with the shared train-tickets expense">
</p>
<p><em>A trip: the plan, the map, and a booking with the expense that paid for it.</em></p>
<p>
<img src="docs/screenshots/follow-cover.webp" width="240" alt="The follow link of a finished trip: 15 days, 5 towns, 870 km, 16 photos"> <img src="docs/screenshots/follow-story.webp" width="240" alt="The journey slideshow: the map of Milan with a photo pinned where it was taken"> <img src="docs/screenshots/follow-days.webp" width="240" alt="The follow link's day-by-day view: the route on the map and the first day's plan">
</p>
<p><em>What a follower sees: the cover, the journey with the photos, and the day-by-day view.</em></p>

All names, numbers and trips are demo data; the photos are public domain.

## How it's modeled

The obvious schema is `(:Person)-[:OWES {amount}]->(:Person)` — and it's a trap. Every new expense means finding, updating, or deleting edges between every pair involved, and the moment an update is missed, your balances silently drift from reality.

Instead, every expense is its own node, and nothing else is stored:

```cypher
MATCH (payer:User)-[:PAID]->(e:Expense)-[o:OWED_BY]->(u:User)
RETURN payer, e, o, u
```

You paid €96 for the cabin weekend; Mila owes €32, Theo owes €40. That's one `Expense` node, one `PAID` relationship in, two `OWED_BY` relationships out.

**Balances are derived, never stored.** What Mila owes you is summed on the fly from every `PAID`/`OWED_BY` pair across your shared groups. There's no balance field to keep in sync, so there's nothing to drift, and the full history of *why* a balance is what it is stays queryable.

**Settlements aren't a separate concept.** Paying someone back is just another `Expense` node, with a second label (`:Expense:Settlement`; a balance transfer is `:Expense:Transfer`) — the same traversal that computes balances handles them for free.

## Trips

A group can plan a holiday. The same rule applies as for balances: store the facts, derive the rest.

```cypher
MATCH (g:Group)<-[:PLANNED_IN]-(t:Trip)<-[:PART_OF]-(i:TripItem)
OPTIONAL MATCH (i)-[:AT|DEPARTS_FROM|ARRIVES_AT]->(p:Place)
OPTIONAL MATCH (e:Expense)-[:PAYS_FOR]->(i)
RETURN t, i, p, e
```

Every item carries `:TripItem` plus what it is — `:Transport`, `:Stay` or `:Activity` — so the timeline, the attachments and the expense link each need one query rather than three. A `Place` is a node of the trip, not fields on an item: the airport you land at and the one you fly home from are the same node, so it is entered once, corrected once, and gets one pin.

The itinerary is the items ordered by `start`; the map is the trip's places that have coordinates; what an item has cost so far is the sum of the `Expense` nodes pointing at it with `PAYS_FOR`. None of the three is stored. Creating an expense from an item is an ordinary expense with one extra relationship, so balances neither know nor care that trips exist.

Times are local wall-clock strings, as printed on the ticket, with no timezone. That is a deliberate limit: it is always right to read, and only wrong to *sort* on a day that crosses timezones.

Uploaded tickets live on disk, outside the API's directory (`UPLOAD_DIR`); the graph holds an `Attachment` node with the name, type and size. Place search uses Komoot's public Photon as you type (OpenStreetMap data, results near the trip first), with OpenStreetMap's Nominatim as the fallback for explicit searches, both proxied and rate-limited by the API. The map is a self-hosted [Protomaps](https://protomaps.com/) vector basemap: one PMTiles file of the whole planet (OpenStreetMap data), refreshed monthly and read with HTTP range requests, drawn by MapLibre, with a cached raster tile proxy as the fallback.

"Find a route" searches public-transport connections through [Transitous](https://transitous.org/), a community-run MOTIS instance built on the open timetables operators publish, so coverage differs by region and kind of transport. Transitous answers in UTC; the API turns a search time into UTC with the timezone at the place's coordinates (`@photostructure/tz-lookup`, offline) and gives every leg back on the wall clock of its own stops, so the legs of a chosen connection become ordinary transport items, added in one transaction. Searches are cached, sent one at a time and rate-limited per user, with a User-Agent naming `APP_URL` and `CONTACT_EMAIL`, as Transitous's usage policy asks.

## Features

- Groups with multi-currency support and daily exchange-rate snapshots
- Expenses with hierarchical categories, arbitrary per-person shares, and settlements
- Balance transfers between groups
- Receipts on expenses (photos or PDFs), and an activity feed of who added, changed or deleted what
- Insights: spending per category and over time
- Trips planned per group: transport, stays and activities on a day-by-day list, a timeline and a map, with booking details and attached tickets, each able to create the expense that pays for it
- Trip map with a filter per kind of journey, and a clean view for photo books
- Ticket codes: read a QR code or barcode from a screenshot, PDF or the camera, and show it full screen at the gate, offline too
- Trips kept on the device, so tickets and documents open without a connection
- Public-transport route search for trips (Transitous), adding a chosen connection's trains and buses as items
- Trip photos from Immich: your own server, and optionally albums shared from other Immich servers (off by default, behind an SSRF guard)
- Follow links: a public view of a trip up to today, and once it has ended a slideshow that travels the route on a map with the trip's photos (all, Immich favourites, or none per link)
- Share files from other apps straight into Splitty (Web Share Target)
- Passkey (WebAuthn) and password login
- Push notifications for group activity
- Installable PWA with an offline-friendly service worker
- Animated cat avatar with an idle / success / fail state machine

## Stack

- **API** — Node.js, Express, Neo4j (`neo4j-driver` + APOC), JWT, WebAuthn, `web-push`, Nodemailer
- **Web** — React, Vite, React Router, Recharts, Leaflet + MapLibre (Protomaps/PMTiles), zxing-wasm and bwip-js for ticket codes, pdf.js
- **Infra** — Nginx, with the API and Neo4j as native systemd services

## Running it

This is an npm workspaces monorepo: one `package.json` and one `package-lock.json` at the root, with `api/` and `web/` as workspaces. `npm install` at the root installs both.

### Local dev

```bash
cp .env.example .env                        # fill in the values
docker compose -f compose.dev.yaml up -d    # Neo4j only, exposed on bolt://localhost:7688
npm install
npm run dev                                 # api on :3000, web on :5173
```

`npm run dev:api` and `npm run dev:web` run either half on its own.

Three settings want local values, on top of the secrets in `.env`:

- `NEO4J_URI=bolt://localhost:7688` in `.env` — where `compose.dev.yaml` puts Neo4j.
- `RP_ORIGIN=http://localhost:5173` in `.env` — the API builds its CORS allow-list from this, and the Vite dev server's origin has to be on it.
- `VITE_API_TARGET=http://localhost:3000` in `web/.env.local` — the dev server proxies `/api` to this; the default (`http://api:3000`) is a leftover from the Docker setup and does not resolve locally. It has to live in `web/.env.local` rather than the root `.env`, because Vite reads env files relative to the `web/` workspace.

### How the live instance runs

As native systemd services (migrated off Docker Compose on 2026-08-25; the Docker files were removed on 2026-12-01). The frontend is a plain Vite build, served as static files by Nginx from `/var/www/splitty/` on a reverse-proxy host, which also proxies `/api/` to a second host running `splitty-api.service` (Node 24) and `neo4j.service`.

Deploys run from a build host:

```sh
./scripts/deploy.sh              # web + API
./scripts/deploy.sh --dry-run    # print the plan, change nothing
./scripts/deploy.sh --web-only   # frontend only
./scripts/deploy.sh --api-only   # API only
```

Neither half is ever edited in place: each is staged next to the live copy, validated, then swapped in with a single `rename(2)`, keeping the outgoing version as a rollback target. Health checks then have to pass, or every tier the run touched is rolled back automatically.

Two constraints there are worth knowing before reorganising any of it, because neither is visible in the code:

- **The frontend is built on the build host, never on the API host.** That box has 1.5 GB of RAM and Neo4j claims most of it; a Vite/Rollup build there OOMs and takes the database down with it. Building elsewhere is safe precisely because the output is pure static files — no native code, no host-specific paths.
- **The API's dependencies are installed on the API host, never copied in.** `bcrypt` is a native addon compiled against a specific Node ABI, and the build host runs a different Node major than the API host. Shipping a `node_modules` built on the wrong one produces a service that won't start.

[`docs/deploying.md`](docs/deploying.md) is the full story — topology, the health gate and its rollback drill, `npm ci` vs `npm install` in a workspaces repo, and the gotchas. The script itself is written for my homelab, with hosts and paths hardcoded; it's in the repo as a description of the shape of the deploy, not as something you can run unmodified.

## Tests

Nothing is deployed without passing these, and `deploy.sh` runs them itself:

- **API tests** (`scripts/test-api.sh`) start the API from the working tree and call it over HTTP against a throwaway Neo4j that each test file wipes: balances, splits, currencies, settlements, and who may see what.
- **Web:** ESLint, unit tests (`npm test`), and a headless smoke test that opens every page against mock data (`npm run smoke`).
- **Route check:** every top-level page must be on the reverse proxy's allow-list, or the live site would answer 404.
- **After a deploy:** a health gate and a live check of the API's main routes; failure rolls back automatically.

## Backups

Neo4j Community Edition doesn't support online (zero-downtime) backups — that's an Enterprise-only feature. `scripts/backup-neo4j.sh` briefly stops `neo4j.service`, tars up the live data directory, and starts it back up. It asks systemd which binary the service actually runs rather than hardcoding a versioned path, so a Neo4j upgrade can't silently leave it backing up a stale directory. Written for the native deployment; it assumes the checkout lives at `/opt/splitty` and writes to `/opt/backups/neo4j`.

Restarting the database empties its page cache, which used to make the first visit of the day slow, so the script then waits until Cypher actually answers and warms the store and the balance query plan before it exits.

Run nightly via cron:

```
0 3 * * * /opt/splitty/scripts/backup-neo4j.sh
```

Backups older than 7 days are pruned on the API host; a copy on a separate disk is kept for 14 days. Those two numbers are deliberate: the privacy page promises that a deleted account is in no backup after 14 days. A deleted account also goes on a small deletion list kept outside the backups, which is re-applied after any restore, so an older backup can't bring it back.

## License

MIT — see [LICENSE](LICENSE).

---

Built by [Jonas Fiers](https://www.jonasfiers.eu) — software engineer in Ghent, usually somewhere between low-code platforms and graph databases.
