#!/usr/bin/env bash
#
# Upgrade the native Neo4j of one Splitty container — run this FROM devbox. (2026-12-13)
#
#   scripts/neo4j-upgrade.sh qa    [YYYY.MM.P]   CT116, Splitty QA          (do this first)
#   scripts/neo4j-upgrade.sh prod  [YYYY.MM.P]   CT104, Splitty production  (after QA, with Jonas's OK)
#   add --dry-run (last) to do steps 1-3 only, show the result and remove it again: nothing stops.
#   NEO4J_UPGRADE_TEST_FAIL=1 (qa only) fails on purpose after the new Neo4j passed its count gate: tests the rollback.
#
# Without a version it takes the newest calendar release tag of neo4j/neo4j (same rule as
# the daily update report, /root/dev/update-check.py). Never downgrades.
#
# Layout it expects (and keeps): Neo4j Community from the official tarball in a versioned
# dir /opt/neo4j-<version>, run by neo4j.service (ExecStart/WorkingDirectory/ReadWritePaths
# name that dir), JDK in /opt/java21, APOC core in plugins/, and our own settings appended
# to the default neo4j.conf below a "# --- local settings" marker line.
#
# Steps:
#   prod: vzdump of CT104 to hdd-backup first (on pve, snapshot mode, no downtime)
#   1. download neo4j-community-<v>-unix.tar.gz, check its .sha256, unpack to /opt/neo4j-<v>
#   2. APOC: the tarball ships the matching apoc-<v>-core.jar in labs/; copy it to plugins/
#   3. conf: the NEW default neo4j.conf + our local block from the old one (paths rewritten)
#   4. stop splitty-api, count nodes + relationships, stop neo4j
#   5. copy data/ (the old dir is never touched), point neo4j.service at the new dir
#      (old unit kept as neo4j.service.<old>.bak), start neo4j
#   6. gates: the same node + relationship counts, apoc.version() = <v>, then
#      splitty-api /health 200 and scripts/api-live-check.js (read-only route + balance check)
#   Any failure after the stop puts the old unit back and restarts the old Neo4j and the
#   API on the untouched old data; the new dir is left as /opt/neo4j-<v>.failed-<time>.
# Kept afterwards: the previous version dir (rollback) — older /opt/neo4j-YYYY.* dirs are
# removed. Downtime: the API is stopped from step 4 until the gates pass (~1-2 min).
#
# Rollback by hand later: systemctl stop splitty-api neo4j;
#   cp /etc/systemd/system/neo4j.service.<old>.bak /etc/systemd/system/neo4j.service;
#   systemctl daemon-reload; systemctl start neo4j splitty-api
#   (writes made since the upgrade are then lost: they exist only in the new dir).
set -euo pipefail

DRY=0; ARGS=(); for a in "$@"; do [ "$a" = --dry-run ] && DRY=1 || ARGS+=("$a"); done
TARGET="${ARGS[0]:-}"; WANT="${ARGS[1]:-}"
case "$TARGET" in
  qa) CT=116 ;; prod) CT=104 ;;
  *) sed -n 5,7p "$0"; exit 2 ;;
esac
[ -z "$WANT" ] || [[ "$WANT" =~ ^20[0-9]{2}\.[0-9]{2}\.[0-9]+$ ]] || { echo "version must look like 2026.11.0" >&2; exit 2; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=/dev/null
. "$SCRIPT_DIR/deploy.env"
pve_ssh() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$PVE_SSH" "$@"; }
log() { printf '==> %s\n' "$*"; }

if [ -z "$WANT" ]; then
  WANT=$(curl -sSf --max-time 30 "https://api.github.com/repos/neo4j/neo4j/tags?per_page=50" |
         python3 -c 'import json,re,sys
tags=[t["name"] for t in json.load(sys.stdin) if re.fullmatch(r"20\d\d\.\d\d\.\d+", t["name"])]
print(sorted(tags, key=lambda t: tuple(map(int, t.split("."))))[-1])')
  log "newest Neo4j release: $WANT"
fi

CUR=$(pve_ssh "pct exec $CT -- systemctl show -p ExecStart --value neo4j" | grep -o '/opt/neo4j-[0-9.]*' | head -1)
CUR=${CUR#/opt/neo4j-}
[ -n "$CUR" ] || { echo "could not read the current Neo4j dir from neo4j.service on CT$CT" >&2; exit 1; }
[ "$CUR" != "$WANT" ] || { log "CT$CT already runs Neo4j $CUR"; exit 0; }
[ "$(printf '%s\n%s\n' "$CUR" "$WANT" | sort -V | tail -1)" = "$WANT" ] ||
  { echo "refusing to downgrade CT$CT from $CUR to $WANT" >&2; exit 1; }
log "CT$CT ($TARGET): Neo4j $CUR -> $WANT"

if [ "$TARGET" = prod ] && [ "$DRY" = 0 ]; then
  log "vzdump of CT104 first (snapshot mode, no downtime; takes a few minutes)"
  pve_ssh "vzdump 104 --storage hdd-backup --mode snapshot --compress zstd --quiet 1" ||
    { echo "vzdump failed: nothing changed" >&2; exit 1; }
fi

# The remote part. Arguments: <current version> <new version> <dry 0|1> <testfail 0|1>.
TESTFAIL=${NEO4J_UPGRADE_TEST_FAIL:-0}
[ "$TESTFAIL" = 0 ] || [ "$TARGET" = qa ] || { echo "NEO4J_UPGRADE_TEST_FAIL is for qa only" >&2; exit 2; }
pve_ssh "pct exec $CT -- bash -s -- $CUR $WANT $DRY $TESTFAIL" <<'REMOTE'
set -Eeuo pipefail
CUR="$1"; V="$2"; DRY="$3"; TESTFAIL="$4"; OLD=/opt/neo4j-$CUR; NEW=/opt/neo4j-$V
UNIT=/etc/systemd/system/neo4j.service; ENVF=/etc/splitty-api.env
log() { printf '    [%s] %s\n' "$(hostname)" "$*"; }
CREATED=0; ARMED=0
early_fail() { trap - ERR; log "stopped at line ${1:-?} (nothing live changed)"; [ "$CREATED" = 0 ] || rm -rf "$NEW"; rm -rf "${W:-}"; exit 1; }
trap 'early_fail $LINENO' ERR
fail() { log "$*"; if [ "$ARMED" = 1 ]; then rollback; else early_fail; fi; }

# ---- preflight
[ -x "$OLD/bin/neo4j" ] && [ -f "$OLD/conf/neo4j.conf" ] || { log "no Neo4j in $OLD"; exit 1; }
[ ! -e "$NEW" ] || { log "$NEW exists already (an earlier try?): move it away first"; exit 1; }
grep -q "$OLD" "$UNIT" || { log "$UNIT does not name $OLD"; exit 1; }
MARK=$(grep -n '^# --- local settings' "$OLD/conf/neo4j.conf" | head -1 | cut -d: -f1)
[ -n "$MARK" ] || { log "no '# --- local settings' marker in $OLD/conf/neo4j.conf"; exit 1; }
NEED=$(( $(du -sm "$OLD/data" | cut -f1) + 1200 ))   # data copy + unpacked tarball + margin
FREE=$(df -m --output=avail /opt | tail -1 | tr -d ' ')
[ "$FREE" -gt "$NEED" ] || { log "only ${FREE} MB free on /opt, need ${NEED} MB"; exit 1; }

# Cypher over Neo4j's HTTP API with the API's own credentials (never on a command line).
unq() { local v="$1"; v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"; printf '%s' "$v"; }
NU=$(unq "$(sed -n 's/^NEO4J_USER=//p' "$ENVF" | tail -1)")
NP=$(unq "$(sed -n 's/^NEO4J_PASSWORD=//p' "$ENVF" | tail -1)")
[ -n "$NU" ] && [ -n "$NP" ] || { log "NEO4J_USER/NEO4J_PASSWORD not found in $ENVF"; exit 1; }
cyval() { # cyval <cypher returning one value> -> prints that value, fails on any error
  local esc out
  esc=$(printf '%s:%s' "$NU" "$NP" | sed 's/\\/\\\\/g; s/"/\\"/g')
  out=$(printf 'user = "%s"\n' "$esc" | curl -sS --max-time 30 -K - \
        -H 'Content-Type: application/json' \
        -d "{\"statements\":[{\"statement\":\"$1\"}]}" http://127.0.0.1:7474/db/neo4j/tx/commit) || return 1
  printf '%s' "$out" | python3 -c 'import json,sys
r=json.load(sys.stdin)
if r.get("errors"): sys.exit("neo4j: "+r["errors"][0].get("code","?"))
print(r["results"][0]["data"][0]["row"][0])'
}
wait_neo4j() { for _ in $(seq 1 90); do cyval "RETURN 1" >/dev/null 2>&1 && return 0; sleep 2; done; return 1; }
wait_api() {
  for _ in $(seq 1 40); do curl -sf -o /dev/null --max-time 2 http://127.0.0.1:3000/health && return 0; sleep 1; done
  return 1
}
cyval "RETURN 1" >/dev/null || { log "can't query the running Neo4j $CUR (credentials?)"; exit 1; }

# ---- 1. tarball
T=neo4j-community-$V-unix.tar.gz; W=$(mktemp -d /var/tmp/neo4j-up.XXXXXX); cd "$W"
curl -sSfLO --max-time 600 "https://dist.neo4j.org/$T"
curl -sSfL --max-time 60 "https://dist.neo4j.org/$T.sha256" -o "$T.sha256"
echo "$(tr -d ' \n' < "$T.sha256" | cut -c1-64)  $T" | sha256sum -c --quiet; log "sha256 ok"
tar xzf "$T"; [ -d "neo4j-community-$V" ] || { log "unexpected tarball layout"; exit 1; }
mv "neo4j-community-$V" "$NEW"; CREATED=1; cd /; rm -rf "$W"; W=

# ---- 2. APOC core, from the same verified tarball
APOC=$(ls "$NEW"/labs/apoc-"$V"-core.jar 2>/dev/null | head -1) || true
[ -n "$APOC" ] || fail "no labs/apoc-$V-core.jar in the tarball: not continuing"
cp "$APOC" "$NEW/plugins/"; log "APOC $(basename "$APOC")"

# ---- 3. conf: new default + our local block
{ echo "# --- local settings carried over from $CUR ($(date +%F), scripts/neo4j-upgrade.sh) ---"
  tail -n +$((MARK + 1)) "$OLD/conf/neo4j.conf" | sed "s#$OLD#$NEW#g"
} >> "$NEW/conf/neo4j.conf"
chown -R neo4j:neo4j "$NEW"
log "conf: $(grep -c . <(tail -n +$((MARK + 1)) "$OLD/conf/neo4j.conf")) local lines appended to the $V default"

if [ "$DRY" = 1 ]; then
  log "dry run: local block in the new conf:"; sed -n '/^# --- local settings carried over/,$p' "$NEW/conf/neo4j.conf" | sed 's/^/        /'
  log "dry run: plugins: $(ls "$NEW/plugins" | tr '\n' ' ')"
  trap - ERR; rm -rf "$NEW"; log "dry run: removed $NEW again, nothing live touched"; exit 0
fi

# ---- 4. stop + count
STAMP=$(date +%Y%m%d-%H%M%S)
rollback() {
  trap - ERR; ARMED=0
  log "FAILED: putting Neo4j $CUR back"
  systemctl stop splitty-api neo4j || true
  [ ! -f "$UNIT.$CUR.bak" ] || cp -a "$UNIT.$CUR.bak" "$UNIT"
  systemctl daemon-reload
  systemctl start neo4j
  wait_neo4j || log "old Neo4j does not answer yet: check journalctl -u neo4j"
  systemctl start splitty-api
  wait_api && log "API back on Neo4j $CUR" || log "API /health not 200 yet: check journalctl -u splitty-api"
  mv "$NEW" "$NEW.failed-$STAMP"; log "new dir left in $NEW.failed-$STAMP"
  exit 1
}
trap rollback ERR; ARMED=1
systemctl stop splitty-api
NODES=$(cyval "MATCH (n) RETURN count(n)"); RELS=$(cyval "MATCH ()-[r]->() RETURN count(r)")
log "before: $NODES nodes, $RELS relationships"
systemctl stop neo4j

# ---- 5. data + unit
rm -rf "$NEW/data"; cp -a "$OLD/data" "$NEW/data"
cp -a "$UNIT" "$UNIT.$CUR.bak"
sed -i "s#$OLD#$NEW#g" "$UNIT"
systemctl daemon-reload
systemctl start neo4j
wait_neo4j || fail "Neo4j $V does not answer within 3 min"

# ---- 6. gates
N2=$(cyval "MATCH (n) RETURN count(n)"); R2=$(cyval "MATCH ()-[r]->() RETURN count(r)")
log "after:  $N2 nodes, $R2 relationships"
{ [ "$N2" = "$NODES" ] && [ "$R2" = "$RELS" ]; } || fail "counts differ"
[ "$TESTFAIL" = 0 ] || fail "forced failure (NEO4J_UPGRADE_TEST_FAIL)"
AV=$(cyval "RETURN apoc.version()"); log "apoc.version() = $AV"
[ "$AV" = "$V" ] || fail "APOC does not match $V"
systemctl start splitty-api
wait_api || fail "API /health not 200 within 40 s"
trap - ERR; ARMED=0

# ---- keep one previous version
for d in /opt/neo4j-20*; do
  [[ "$d" =~ ^/opt/neo4j-20[0-9]{2}\.[0-9]{2}\.[0-9]+$ ]] || continue
  [ "$d" = "$OLD" ] || [ "$d" = "$NEW" ] || { rm -rf "$d"; log "removed old $d"; }
done
log "done: Neo4j $V live, API healthy; rollback dir $OLD, unit backup $UNIT.$CUR.bak"
REMOTE
[ "$DRY" = 0 ] || exit 0

# The API answering correctly, not just running (read only; the same check deploy.sh runs).
log "api-live-check on CT$CT"
scp -q -o BatchMode=yes "$SCRIPT_DIR/api-live-check.js" "$PVE_SSH:/tmp/api-live-check.js"
pve_ssh "pct push $CT /tmp/api-live-check.js /var/tmp/api-live-check.js --perms 755 && rm -f /tmp/api-live-check.js"
if pve_ssh "pct exec $CT -- bash -c 'runuser -u splitty -- /opt/node/bin/node --env-file=/etc/splitty-api.env /var/tmp/api-live-check.js /opt/splitty-api; rc=\$?; rm -f /var/tmp/api-live-check.js; exit \$rc'" | sed 's/^/    /'; then
  log "CT$CT on Neo4j $WANT: all gates passed"
else
  log "api-live-check FAILED on Neo4j $WANT (Neo4j itself passed its gates). Nothing was rolled back:"
  log "decide with Jonas; rollback by hand is in the header of this script."
  exit 1
fi
