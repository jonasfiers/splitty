# Deploying Splitty

There is one deploy path: `scripts/deploy.sh`, run **from devbox**.

```sh
cd /root/dev/splitty
./scripts/deploy.sh              # full deploy: web + API
./scripts/deploy.sh --dry-run    # print the plan, change nothing
./scripts/deploy.sh --web-only   # frontend only
./scripts/deploy.sh --api-only   # API only
```

Splitty runs natively under systemd. There is no Docker anywhere in this
homelab; the Docker-era `compose.yaml`, `Dockerfile`s and `web/nginx.conf`
were removed on 2026-12-01. `compose.dev.yaml` (a local Neo4j for dev) stays.

## Where things get built, and why

This is the part that is not obvious from reading the code, so it is written
down here and repeated in the header of `scripts/deploy.sh`.

### The frontend is built on devbox. Never on CT104.

CT104 has **1536 MB of RAM in total**, and Neo4j's `MemoryMax` claims about
1350 MB of it. There is no headroom there for a Vite/Rollup build — it will
OOM, and it will take Neo4j down with it. devbox has 3072 MB and a warm
`node_modules`.

This is safe to do off-box because the Vite build is pure static output: no
native code, no host-specific paths. Whatever devbox produces is what any
other machine would produce. CT101, which actually serves the files, has no
Node installed at all and only ever receives a tarball of the finished
`web/dist`.

### The API's dependencies are installed on CT104. Never on devbox.

`api/package.json` depends on **`bcrypt`**, a native addon: its binary only
loads under the Node ABI it was built or prebuilt for.

- devbox runs **Node 26** (official tarball in `/opt/node`, since 2026-12-09)
- CT104 (and QA) run **Node 26** (since 2026-12-09), at `/opt/node` (version-neutral path; the previous Node is kept
  next to it for rollback, e.g. `/opt/node24`)
- **Upgrading Node** (official tarball everywhere, nothing auto-updates; the daily update report says when):
  `scripts/node-upgrade.sh qa` → `scripts/test-api.sh` → vzdump CT104 → `scripts/node-upgrade.sh prod`;
  `scripts/node-upgrade.sh devbox` → the web gates. It checks the sha256 and bcrypt under the new Node before
  swapping, health-checks after, and puts the old Node back by itself on failure (rollback tested 2026-12-09).
- **Upgrading Neo4j** (official tarball in `/opt/neo4j-<version>`, JDK `/opt/java21`; the daily report says when):
  `scripts/neo4j-upgrade.sh qa` → check QA → `scripts/neo4j-upgrade.sh prod` (takes the vzdump of CT104 itself).
  Without a version it takes the newest calendar release; `--dry-run` downloads, verifies and builds the new dir,
  then removes it (nothing stops). It checks the sha256, takes APOC from the tarball's `labs/`, appends our
  `# --- local settings` block to the new default `neo4j.conf`, copies `data/` (the old dir stays untouched),
  and gates on equal node/relationship counts, `apoc.version()`, `/health` and `api-live-check.js`. A failing
  Neo4j gate puts the old unit and dir back by itself (rollback tested on QA 2026-12-13 with `NEO4J_UPGRADE_TEST_FAIL=1`);
  one previous version dir is kept. API downtime under 1 min (QA and prod, 2026-12-13).

Installing `node_modules` on devbox and copying the tree to CT104 would ship a
`bcrypt.node` for the wrong ABI, and `splitty-api.service` would fail to
start. So `npm ci --omit=dev` always runs **on CT104**, with
`/opt/node/bin/npm`, as the `splitty` service account. The deploy then
hashes with bcrypt under the container's Node before cutting over, so an ABI mistake fails
the deploy instead of the service.

Two related traps:

- `/opt/node/bin/npm` has an `#!/usr/bin/env node` shebang and there is no
  `node` on the default `PATH`. Calling npm by absolute path is *not* enough —
  `/opt/node/bin` has to be on `PATH`.
- The `splitty` account's shell is `nologin`, so only `runuser -u splitty --`
  (which execs directly rather than through a login shell) works.

### Consequence: the two halves get their source differently

The **web** half is built from the devbox worktree. The **API** half is
`git pull`ed on CT104 from GitHub. So an API deploy can only ever reach a
**pushed** commit, and `deploy.sh` refuses to run the API stage if `HEAD` is
not contained in `origin/main`. Use `--web-only` if you deliberately want to
publish an unpushed frontend change.

## Topology

| Host  | Role                                                        |
| ----- | ----------------------------------------------------------- |
| devbox (CT111) | dev repo, **build host**, where `deploy.sh` runs   |
| pve   | Proxmox host; the only way into the containers (`pct exec`) |
| CT101 | native nginx; serves `/var/www/splitty`, proxies `/api/` to CT104:3000 |
| CT104 | `splitty-api.service` (`/opt/splitty-api`) + `neo4j.service` |

The addresses are not in the repo: `deploy.sh`, `deploy-qa.sh` and
`test-api.sh` read them from `scripts/deploy.env` (git-ignored). Copy
`scripts/deploy.env.example` and fill in pve's ssh target, CT104's address and
the two Tailscale-only URLs; the scripts stop with a clear message without it.

Everything reaches the containers as devbox → `ssh pve` → `pct exec`. Nested
quoting through that chain breaks past two or three layers, so `deploy.sh`
never inlines shell snippets remotely: it `pct push`es `deploy-ct101-web.sh`
and `deploy-ct104-api.sh` into the containers and runs them there with plain
word arguments.

## What a deploy actually does

**Before anything is published (web).** Three gates, all on devbox; any
failure stops the deploy with the live site untouched:

- *Routes:* every top-level route in `web/src/App.jsx` must be in CT101
  nginx's SPA allowlist (`scripts/check-routes.mjs`), or that page would 404
  on production only. QA has no allowlist, so `deploy-qa.sh` just warns.
- *Lint:* `npm run lint -w web` (ESLint, `web/eslint.config.js`). Errors stop
  it; hook-dependency warnings are shown only.
- *Smoke test:* `web/smoke/smoke.mjs` opens the fresh build in headless
  Chromium against a made-up API (`web/smoke/server.mjs`): every page opens
  without errors, an open page moves onto a new build only on returning to
  the foreground, and sharing a file into Splitty works. Run it by hand with
  `npm run build -w web && npm run smoke -w web`. A new page goes in `PAGES`
  in smoke.mjs, and the data it needs in server.mjs. `--skip-smoke` bypasses
  it (only if Chromium itself is broken).

**Before anything is deployed (API).** `scripts/test-api.sh` sends this
worktree's `api/` (with `api/tests/`) to CT116 and runs `node --test` there
against the tests' own Neo4j (`splitty-test-neo4j`, port 7697, localhost only,
started for the run and stopped after; its data is wiped by every test file
and never holds anything real). Each test file starts the API from the
checkout and calls it over HTTP: balances and splits, editing and deleting,
currencies, settlements and balance transfers, leaving a group, and who may
see or change what (groups, expenses, trips), and security: sign-up,
verification, sign-in, password reset and change, email change, sessions,
rate limits, account deletion (incl. re-applying it after a restore), and the
links that work without signing in (invites, signed file links, follow links).
Mail goes to the tests' own catcher (`api/tests/mailbox.js`); the deletion
list to a fresh file in CT116's `/dev/shm`. A failing test stops the deploy
before anything is built. Tests marked `todo` are known issues: they show,
but don't stop it. `--skip-api-tests` only if CT116 itself is down. One-time
setup on CT116: `scripts/test-api.sh --setup` (idempotent; the helpers refuse
to wipe any database that is not the tests' own). Web unit tests
(`npm test -w web`, e.g. the settle-up plan) run next to lint.

**After the API swap.** Besides the four health checks, `scripts/api-live-check.js`
runs on CT104 as the service user: read-only calls with a 60-second session of
one existing member (each must answer 200 with the right shape; a failure
rolls back), and a check that every group's balances add up to zero (a
warning only). It prints status codes and counts, no personal data.

**Web (CT101).** Build on devbox → tar → unpack into
`/var/www/splitty.staging.XXXXXX` → validate the payload really contains
`index.html` and `assets/` → swap by rename. The live document root is never
written into file-by-file; it changes identity in a single `rename(2)`, and
the outgoing build is kept at `/var/www/splitty.prev`.

**API (CT104).** `git pull` in `/opt/splitty` → rsync `api/` into an empty
`/opt/splitty-api.new` → derive its `package-lock.json` from the root
lock → `npm ci --omit=dev` with the container's Node → gates: bcrypt hashes, `npm ls
--omit=dev --all` is clean, `index.js` parses → log the top-level versions and
`npm audit --omit=dev` (findings are not fatal) → stop the service, swap the
directory, start. The outgoing app dir is kept at
`/opt/splitty-api.prev`. The live layout is unchanged: the app dir
holds the API's files, one `node_modules/` and that derived lock.

### Which dependency versions the servers run

Exactly those in the committed root `package-lock.json`, on CT104 and on QA
alike (CT116 uses the same mechanism). No server keeps a lock of its own
any more; each deploy builds `node_modules` from scratch. Production takes the
lock from the pushed commit; QA takes it from the devbox **worktree**, so
commit a dependency change before trying it on QA, or QA proves nothing about
what production will get.

The root lock describes the `api` workspace as a two-level tree (most packages
hoisted to `node_modules/`, some nested under `api/node_modules/`), which
cannot simply be flattened into one directory: a hoisted package such as
multer would then pick up api's nested `type-is` 2.x instead of its own 1.x.
`scripts/api-lock-from-root.js` therefore re-places the API's dependency graph
into a tree rooted at the API and writes it as a standalone lock:

- every entry (version, resolved URL, integrity) is copied unchanged from the
  root lock; nothing is resolved or fetched;
- bundled and linked packages are refused, and optional peers are only
  checked, never added;
- every dependency edge is re-resolved in the new tree and must land on the
  same version and integrity as in the root tree, or the script fails;
- the lock's root entry is the root lock's `api` entry, so `npm ci` refuses to
  install when `api/package.json` and the committed lock disagree (and never
  rewrites the lock).

Web packages never get there: only the API's closure is walked, and
`--omit=dev` drops nodemon.

npm 11 on the servers withholds install scripts it has not been told to allow
and warns `install-scripts ... bcrypt@6.0.0 (install: node-gyp-build)`. That
is expected: bcrypt ships prebuilt binaries for linux-x64 and loads them at
`require()` time, and the bcrypt gate fails the deploy before cutover if it
ever cannot.

### Updating dependencies

On devbox, at the repo root: `npm update` (or edit a range in
`api/package.json` and `npm install`) → commit `package-lock.json` (and
`api/package.json`) → `./scripts/deploy-qa.sh --api-only` → push →
`./scripts/deploy.sh --api-only`. An `overrides` entry only works in the root
`package.json` (npm ignores it in a workspace), and the API deploy only
accepts overrides that stay inside the ranges asking for that package (say, a
newer patch within `^2.3.0`). The standalone lock cannot carry an override, so
one that forces a version outside a range fails the deploy before cutover with
"root overrides are not supported by the API deploy".

## The health gate

After the swaps, four checks must return 200:

| Check                              | Run from | Why there |
| ---------------------------------- | -------- | --------- |
| `127.0.0.1:3000/health`            | CT104    | the API process itself |
| `$API_HOST:3000/health`            | CT101    | the path nginx actually proxies over |
| `https://splitty.jonasfiers.eu/`   | devbox   | a genuine outside-in view |
| `$NEO4J_URL`                       | CT115    | Tailscale-only name served by CT115; devbox is not on Tailscale, CT101 is public-only |

If any check fails, **every tier this run touched is rolled back
automatically** (previous directory restored, service restarted), the checks
are re-run, and the script exits non-zero. A `--web-only` run only rolls back
the web tier.

If the API stage fails *before* the cutover, the live app directory was never
touched and the API is deliberately **not** rolled back — doing so would
replace a healthy version with an older one. The remote script signals this
with exit code 10 (pre-cutover) versus 11 (post-cutover).

Rejected versions are kept as `/var/www/splitty.failed` and
`/opt/splitty-api.failed` for inspection. Delete them once you have
looked.

### Testing the rollback

`--simulate-failure=<check>` forces one health check to report a failure, so
the whole rollback path can be exercised against production on demand:

```sh
./scripts/deploy.sh --simulate-failure=public
```

This performs a **real** deploy and then rolls it back. The simulation is
lifted before the post-rollback verification, so the final checks are honest.

### The app cannot change its own code

After `npm ci` (run as `splitty`, so no install script runs as root) the new directory is
handed to root, and `splitty-api.service` lists only the upload directory and the deletion
list in `ReadWritePaths`. A compromised API can therefore not plant code that survives a
restart. Anything new the API has to write goes in its own directory under `/var/lib`, with
a `ReadWritePaths` line, never in `/opt/splitty-api`.

## npm ci vs npm install

This repo is an **npm workspaces** monorepo. The lockfile that matters is
`package-lock.json` at the repo root, and it covers both the `api` and `web`
workspaces. `web/` has no lockfile of its own, and `web/node_modules` being
nearly empty is normal — dependencies hoist to the root `node_modules`, it is
not a broken install.

`deploy.sh` checks for the root lockfile and uses:

```sh
npm ci --workspace web
```

`npm ci` because the lockfile exists and is in sync, so builds are
reproducible. `--workspace web` because a bare `npm ci` would also install the
API's dependencies on devbox — including compiling bcrypt against devbox's Node,
which is wasted work for a tree that must never be shipped to CT104. If the
root lockfile is ever missing, the script falls back to `npm install
--workspace web` and says so.

## Notes and gotchas

- `/opt/splitty/.env` and `/etc/splitty-api.env` hold live secrets. They are
  also **not safely `source`-able**: `EMAIL_FROM` contains an unquoted `<`.
  Use `grep`/`cut` if you need a value out of them.
- `/opt/splitty` on CT104 keeps two intentional untracked files,
  `backup-neo4j.sh.docker-era.bak` and `compose.yaml.pre-stage1.bak`. The
  dirty-checkout guard uses `git status --porcelain -uno`, so untracked files
  never block a deploy. Modified *tracked* files do, on purpose — the deploy
  refuses to pull over them rather than discarding someone's work.
- `scripts/backup-neo4j.sh` is run by cron on CT104 out of `/opt/splitty`, so
  a deploy's `git pull` updates the live backup script too. That is deliberate
  (see the header of that script).
- The public site sits behind Cloudflare, which injects its own script into
  `index.html`. The HTML you get from `https://splitty.jonasfiers.eu/` will
  therefore not hash-match the built file; fetch from CT101 with a `Host:`
  header to compare bytes against `web/dist`.

## Route planner contact address

The route planner identifies itself to Transitous as `Splitty/<api version> (<APP_URL>; <CONTACT_EMAIL>)`, as its usage policy asks. `CONTACT_EMAIL` is optional and read from `/etc/splitty-api.env` like the rest; set it (the technical address) so the volunteers running Transitous can reach someone if Splitty misbehaves. Beyond that the API only needs outgoing HTTPS to `api.transitous.org`; it already reaches `photon.komoot.io` for place search as you type and Nominatim as its fallback, which also supplies English station names.

## Trip attachments need three things outside the repo

Uploaded tickets are files on CT104, not data in Neo4j, and none of what they need is something `deploy.sh` sets up:

- **A directory outside the app dir.** A deploy swaps `/opt/splitty-api` for a fresh copy, so anything stored inside it would vanish with the previous release. The API reads the location from `UPLOAD_DIR` in `/etc/splitty-api.env`; without it, it falls back to `../uploads` next to the app dir, which the service may not write to.
- **Write access under `ProtectSystem=strict`.** The unit makes the whole filesystem read-only except `ReadWritePaths`. Either add the upload directory there or let systemd own it with `StateDirectory=`; otherwise every upload fails with `EROFS` while everything else works.
- **A larger body limit on CT101.** nginx rejects request bodies over 1 MB by default, long before the API's own 10 MB limit is reached. `location /api/` needs `client_max_body_size` raised to a little over 10 MB, or uploads of real PDFs fail with a 413 that never reaches CT104.

The files are covered by the nightly `vzdump` of CT104, not by `scripts/backup-neo4j.sh`: a Neo4j tarball restored on its own brings back `Attachment` nodes whose files are missing.

## Account deletion and restores

Deleting an account (Profile › Delete account) anonymises the user and deletes their
solo groups; see `api/accountDeletion.js`. Before anything is deleted, the user id is
appended to a **deletion list** that lives outside every backup:

| | CT104 (production) | CT116 (QA) |
|---|---|---|
| Host folder (HDD) | `/mnt/hdd/splitty-deletions/prod` | `/mnt/hdd/splitty-deletions/qa` |
| Mounted at | `/var/lib/splitty-deletions` (mp0) | same (mp0), plus prod's folder read-only at `/var/lib/splitty-deletions-prod` (mp1) |
| `/etc/splitty-api.env` | `DELETION_LIST_FILE=/var/lib/splitty-deletions/deleted-users.log` | same, plus `DELETION_LIST_READ_FILES=/var/lib/splitty-deletions-prod/deleted-users.log` |
| Write access | drop-in `splitty-api.service.d/deletion-list.conf` (`[Service]` + `ReadWritePaths=`) | same |

`scripts/setup-deletion-list.sh qa|prod` (run on pve) sets all of this up. Bind mounts
are never included in `vzdump`, so **no backup contains the list**, and restoring a
container or a Neo4j tarball cannot roll it back.

**At every API start, before it listens**, the API reads the list(s) and erases again
every listed account that is not anonymised. So after any restore, starting the API is
enough: deleted accounts are wiped before anything is served (the log says
`Deletion list: N listed, M re-applied`). QA reads production's list because its data is
a copy of production.

The API **refuses to start** if a list folder lacks its `.splitty-deletion-list` marker
(created on the host). That is the sign the bind mount is missing — e.g. a restore that
dropped `mp0` — and an empty folder would otherwise silently skip every re-deletion.
**After restoring CT104 or CT116, check that `mp0` (and on QA `mp1`) is still in
`/etc/pve/lxc/<id>.conf`** and the drop-in is still there; re-run the setup script if not.

Without `DELETION_LIST_FILE` the API runs, but account deletion answers 503.

Every deletion also mails `CONTACT_EMAIL` a notice with the internal id only: a
human-readable record of the list. Keep those mails at least 30 days.

The list holds only random user ids and is kept indefinitely; never edit or truncate it.

## Map tile cache

The maps load their OpenStreetMap tiles from `/api/tiles/{z}/{x}/{y}.png`, never from
openstreetmap.org, so OpenStreetMap does not see visitors (`api/tileProxy.js`). The API
fetches a tile with an identifying User-Agent, at most 4 at a time; nginx keeps a copy as
long as OpenStreetMap's headers allow (about a day), then revalidates it with a cheap 304.

The nginx half lives outside the repo, on CT101 (1 GB) and CT116 (200 MB), under
`/var/cache/nginx/splitty-tiles`. `scripts/setup-tile-cache.sh prod|qa` adds it; run it
inside that container. Its `location ^~ /api/tiles/` must stay ahead of the site's
`\.png$` static-file rule (that is what the `^~` does) and has its own rate limit, since a
map view is dozens of tiles and the general `/api/` limit on CT101 would refuse most.
`X-Cache-Status` (HIT, MISS, REVALIDATED, ...) on a tile response shows the cache working.
Trip photos (`/api/trips/photos/`, and `/api/follow/<token>/photos/` on the follow
name) have their own limit on CT101 too (`splitty_photos_limit`, 30 r/s burst 400), as a
photo grid asks for every thumbnail at once. A rate-limited request gets a 429.

Without the nginx half, tiles still work through the plain `/api/` location on QA, but
not on production: the static-file rule answers 404. Set up the cache before deploying a
web build that uses the proxy. The cache can be emptied at any time (`rm -rf` its
contents, reload nginx).

## Vector base map

The maps draw a vector base map in the browser (`web/src/components/TripMap/basemap.js`):
MapLibre inside Leaflet, from Splitty's own copy of the Protomaps planet (about 140 GB,
zoom 0–15, OpenStreetMap data, ODbL), so labels can be English and dark mode has a real
dark style. Leaflet still draws everything on top (pins, arcs, arrows, pop-ups).

**Files**, on the pve HDD, mounted read-only at `/srv/maps` in the nginx containers:

| Path under `/mnt/hdd/protomaps` | |
|---|---|
| `planet.pmtiles` | relative link to the build in use, e.g. `20261106.pmtiles` |
| `assets/fonts`, `assets/sprites` | label glyphs and icons, protomaps/basemaps-assets (commit in `assets/VERSION`) |

nginx serves only `/maps/planet.pmtiles` and `/maps/assets/`; the browser reads the planet
in pieces with range requests (5–20 ms each from the HDD). Set up per container with
`scripts/setup-vector-map.sh qa|prod`, run on pve: it adds the bind mount (live, no restart)
and the two locations.

**Refreshing the map:** automatic, monthly. `update-basemap.timer` on pve runs
`/root/update-basemap.sh` on the first Sunday of each month at 03:00 (about 1 hour at
the 50 MB/s cap since the faster line of 2026-12-08; needs ~140 GB free on the HDD next to the build in use). On failure the map
in use stays, and `update-basemap-failed.service` mails root the end of the log. Installed
with `scripts/install-basemap-timer.sh` (run it on pve next to `update-basemap.sh`; rerun it
after changing either). By hand: `systemctl start update-basemap` (newest build) or
`systemd-run --unit=update-basemap-manual bash /root/update-basemap.sh YYYYMMDD`;
watch with `journalctl -u update-basemap -f`.
It downloads the newest build next to the current one, checks its md5, moves the link and
deletes the old build. Every few months is plenty.

**Fallback:** if the planet cannot be loaded at all (no mount, missing link, no WebGL), the map
uses the OpenStreetMap raster tiles through the tile proxy (above) instead, with the inverted
dark style. A single tile failing later does not switch it.

**CSP:** MapLibre's worker ships as a separate same-origin `.js` file (`setWorkerUrl`, renamed
from `.mjs` in `vite.config.js`, since nginx's mime.types has no `.mjs`), so `worker-src
'self'` is enough; no `blob:`.

## Security headers and the Content Security Policy

nginx (CT101, CT116) sends X-Frame-Options, X-Content-Type-Options, Referrer-Policy and a
Content-Security-Policy from one snippet, `/etc/nginx/snippets/splitty-security-headers.conf`,
included at server level **and in every location that has its own `add_header`**: nginx
drops an enclosing level's `add_header` lines in such a location. Before this, the app's own
page (index.html, which sets Cache-Control) got none of the headers. A new location with an
`add_header` needs the include too.

`scripts/setup-security-headers.sh prod|qa` sets this up; rerun it to change the policy (it
then only rewrites the snippet). The policy allows only Splitty's own origin: scripts strictly
`'self'`, inline styles allowed (emoji-mart inserts a `<style>`, the map code sets style
attributes), `data:` for fonts and images that the build inlines. Anything new loaded from
elsewhere (a CDN script, an outside image or font, an API called from the browser) is blocked
until added there.

Browsers report what was blocked to `/api/csp-report`; the API logs each kind once an hour:
`journalctl -u splitty-api | grep 'CSP blocked'`.

## QA

`scripts/deploy-qa.sh` (`--web-only`, `--api-only`) publishes **this worktree as it is**
— any branch, committed or not — to CT116 `splitty-qa`, reachable over Tailscale at
`$QA_URL` (from `scripts/deploy.env`). QA runs on a copy of production data with its own
secrets; its mail goes to a local sink and it has no push subscriptions or passkeys.
Use it to look at a change on a working Splitty before it goes to `main`.

`FOLLOW_TODAY=YYYY-MM-DD` in QA's `/etc/splitty-api.env` makes follow pages act as if today
is that day (to try a finished trip's slideshow before it ends; the API logs a warning at
start). Never set it in production.

## Expense kind labels (one-off migration)

Settlements and balance transfers used to be `:Expense` nodes told apart by
`isSettlement: true` / `isTransfer: true`; they are now `:Expense:Settlement`
and `:Expense:Transfer`. The API that reads labels needs the labels to exist,
and the API before it needs the properties, so
`scripts/migrate-expense-kind-labels.sh` runs in phases around the deploy.

The script needs no checkout (CT116 has none). It reads the API's own
`/etc/splitty-api.env` (not `/opt/splitty/.env`, whose `NEO4J_URI` is a dead
Docker-era name) and finds Neo4j through `neo4j.service`. Copy it in through
pve and run it as root, here on CT116; use 104 for production:

```sh
. scripts/deploy.env
scp scripts/migrate-expense-kind-labels.sh "$PVE_SSH:/tmp/mekl.sh"
ssh "$PVE_SSH" "pct push 116 /tmp/mekl.sh /root/mekl.sh && pct exec 116 -- bash /root/mekl.sh phase1"
```

| Phase      | Does                                                                 |
| ---------- | -------------------------------------------------------------------- |
| `phase1`   | adds the labels, keeps the properties; the old API is unaffected     |
| `phase2`   | phase 1 again plus removing the properties, in one transaction       |
| `rollback` | sets the properties again from the labels (labels stay)              |
| `check`    | read-only counts and consistency checks; `--strict` also fails on leftover properties |

Every phase ends with the check (phase2 with `--strict`) and exits non-zero if
any check shows `FAIL`. Every phase is idempotent.

**QA (CT116) first.** `phase1` on CT116 → `./scripts/deploy-qa.sh --api-only`
→ verify (Insights and the profile's expense count leave out transfers,
balances unchanged, settlements and transfers still show as such and can
still be cancelled, but not edited) → `phase2` on CT116. If QA is ever
refreshed from a production copy taken before the migration, run `phase1`
(and later `phase2`) there again.

**Production (CT104).**

1. `phase1` immediately before the deploy. On production data as of
   2026-10 expect 1 settlement and 4 transfer nodes labelled (production
   numbers only; QA and test data differ).
2. `./scripts/deploy.sh --api-only`.
3. `phase1` again right after the deploy, for anything the old API wrote in
   between.
4. Verify as on QA.
5. `phase2`.

**Rolling back.** Once the new API has been deployed, it writes labels only,
so going back to the previous API at any point (before or after phase 2)
means: run `rollback` first, then restore the previous API from
`/opt/splitty-api.prev`.

No index is needed for the labels; the repo creates no indexes or constraints.

## Compression

nginx compresses JavaScript, CSS, JSON and SVG (`/etc/nginx/conf.d/splitty-gzip.conf`, written by
`scripts/setup-gzip.sh`, run inside CT101 and CT116). Debian's default compresses only HTML.

## Albums from other Immich servers (off by default)

Trip photos normally come only from Jonas's own Immich (`IMMICH_PUBLIC_URL` in links,
reached over the LAN at `IMMICH_URL`). Since 2026-12-03 the API can also read shared-album
links from *other* Immich servers on the internet (a friend's), through
`api/externalImmich.js`: https on 443 only, DNS names only, every resolved address must be
global unicast (no LAN, no tailnet 100.64/10, no loopback/link-local/ULA, ...), the socket
is pinned to the checked addresses (no DNS rebinding), redirects are refused, answers are
type- and size-checked, with timeouts, concurrency limits (8 in total, 3 per server), a
per-server circuit breaker and 10 add attempts per user per 15 minutes. Read the module's
header before changing any of it.

- **Switch:** `IMMICH_EXTERNAL=on` in `/etc/splitty-api.env`, then restart the API. Any
  other value (or none) is off. It is checked when an album is added *and* on every read,
  so turning it off stops all traffic to other servers at the next restart; their albums
  stay on the trips and show "switched off".
- **Data:** an album on another server has `origin: 'https://<host>'` on its `PhotoAlbum`
  node; own albums have no `origin`. The log names the server when one is added
  (`journalctl -u splitty-api | grep 'reads from'`) and when one misbehaves; never the key.
- **Home addresses that are "global":** the home IPv6 prefix and the router's public IPv4
  pass the classifier, so `IMMICH_EXTERNAL_DENY` is **required** (comma-separated addresses
  or CIDRs, IPv4 written as IPv4, e.g. `2001:db8:12:3400::/56,<WAN IPv4>`). Unset, empty
  or with one malformed entry, other servers stay **off** whatever `IMMICH_EXTERNAL` says
  (logged at start). On top of it the API refuses the /64 of each of the host's own global
  IPv6 addresses (and any global IPv4 it has), read at start and logged
  (`also refusing this host's own ranges: ...`), so a renumbered prefix is covered after a
  restart; still update the list if the ISP changes the prefix or WAN address.
- **Slow servers:** an album on another server must be read within 45 s, all requests
  together (`IMMICH_EXTERNAL_ALBUM_MS`, 2000–120000), or it shows as unavailable for 30 s;
  a trip's albums are read side by side, so own-Immich albums never wait on it. Images are
  read whole (within 2 MB / 10 MB) before they are sent on, so a slow browser holds no
  connection to the other server; at most 8 at once, so at most ~80 MB in memory.
- **Videos (since 2026-12-13):** play for trip **members** only, streamed through the same
  guarded client (`stream()`: only `GET /api/assets/<uuid>/video/playback` with key/slug,
  one plain `Range` passed on, `video/*` only, safe headers only, `Cache-Control: private,
  no-store`). Follow-link viewers get stills and 404 on the video route: the member route's
  signed link carries the member (`sub`), checked to be on the trip; the follow route has
  none. Limits: 6 streams in total, 4 per server, 3 per member (then 429 "too many videos",
  `Retry-After: 10`), own sockets and slots (never a thumbnail's), cut after 30 s without a
  byte moving, 15 min or 1 GiB per answer (the player resumes with a Range). Streams
  respect an open breaker but never count towards it. The other server's reverse proxy
  must allow `GET /api/assets/<uuid>/video/playback` too.
- **Errors:** members see one message for every failure on the way (DNS, refused address,
  closed port, bad certificate, redirect, timeout, non-Immich answer), so Splitty can not be
  used to probe which addresses answer on 443. The reason is logged (`[photos] https://host:
  <reason>`), never the key.
- **Network:** CT104 needs outgoing HTTPS to the internet (it has it). The address check is
  the only thing keeping a pasted link off the LAN on CT104 (OUTPUT ACCEPT there).
- **Proxies:** the requests use their own `https.Agent` (no keep-alive, no `proxyEnv`), so
  `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` never send them through a proxy, which would resolve
  the name itself, past the address check. A test checks this; keep it that way.
- **Tests:** `api/tests/externalImmich.test.js` (the guard, in-process) and
  `api/tests/photos.test.js` (end to end, with fake Immich servers). The latter reaches its
  fake "other server" on 127.0.0.1 through `SPLITTY_TEST_IMMICH_HOST`, which the API
  honours only with `NODE_ENV=test` and the tests' own Neo4j (`bolt://127.0.0.1:7697`);
  never set it anywhere else (it is ignored, with a warning, if you do).
