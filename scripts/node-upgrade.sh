#!/usr/bin/env bash
#
# Upgrade Node on one machine — run this FROM devbox. (2026-12-09)
#
#   scripts/node-upgrade.sh qa      [vX.Y.Z]   CT116, Splitty QA       (do this first)
#   scripts/node-upgrade.sh prod    [vX.Y.Z]   CT104, Splitty production (after QA + scripts/test-api.sh)
#   scripts/node-upgrade.sh devbox  [vX.Y.Z]   devbox, web builds      (then the web gates)
#
# Without a version it takes the newest release of the major line already installed;
# another major has to be named explicitly. Node is the official tarball from
# nodejs.org in /opt/node on every machine (no repo package: NodeSource's 26.x stopped
# at 26.0.0). The daily update report (/root/dev/update-check.py) says when one is due.
#
# Steps on the target:
#   1. download the tarball + SHASUMS256.txt, check the sha256, unpack to /opt/node.new
#   2. containers: bcrypt (the API's native addon) must hash from the live app
#      (/opt/splitty-api) under the new Node, before anything live changes
#   3. stop the units that run /opt/node, swap /opt/node -> /opt/node.prev-<old>, start
#   4. containers: /health must answer 200 within 40 s; devbox: node and npm must run
#   Any failure after the swap puts the old Node back and restarts the units.
# One previous Node is kept (/opt/node.prev-<old>); older .prev-* dirs are removed.
# Prod: take a vzdump of CT104 first (`vzdump 104 --storage hdd-backup --mode snapshot`).
set -euo pipefail

TARGET="${1:-}"; WANT="${2:-}"
case "$TARGET" in
  qa) CT=116 ;; prod) CT=104 ;; devbox) CT= ;;
  *) sed -n 4,8p "$0"; exit 2 ;;
esac
[ -z "$WANT" ] || [[ "$WANT" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must look like v26.15.0" >&2; exit 2; }

if [ -n "$CT" ]; then
  # shellcheck source=/dev/null
  . "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/deploy.env"
  run() { ssh -o BatchMode=yes "$PVE_SSH" "pct exec $CT -- bash -s -- $*"; }
else
  run() { bash -s -- "$@"; }
fi

run "${WANT:-latest}" <<'REMOTE'
set -Eeuo pipefail
WANT="$1"; N=/opt/node; APP=/opt/splitty-api
log() { printf '    [%s] %s\n' "$(hostname)" "$*"; }
trap 'log "stopped at line $LINENO (nothing live changed yet)"' ERR
[ -x $N/bin/node ] || { log "no $N/bin/node here"; exit 1; }
CUR=$($N/bin/node -v)
if [ "$WANT" = latest ]; then
  WANT=$(curl -sSf --max-time 30 https://nodejs.org/dist/index.json |
         $N/bin/node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=process.argv[1].split(".")[0]+".";
           console.log(JSON.parse(s).find(r=>r.version.startsWith(m)).version)})' "$CUR")
fi
[ "$WANT" != "$CUR" ] || { log "already on $CUR"; exit 0; }
[ "${WANT%%.*}" = "${CUR%%.*}" ] || log "MAJOR change $CUR -> $WANT (named explicitly)"
log "upgrading Node $CUR -> $WANT"

# 1. tarball
T=node-$WANT-linux-x64; W=$(mktemp -d); cd "$W"
curl -sSfLO --max-time 300 "https://nodejs.org/dist/$WANT/$T.tar.xz"
curl -sSfLO --max-time 60 "https://nodejs.org/dist/$WANT/SHASUMS256.txt"
grep " $T.tar.xz\$" SHASUMS256.txt | sha256sum -c --quiet; log "sha256 ok"
tar xJf "$T.tar.xz"; rm -rf $N.new; mv "$T" $N.new; chown -R root:root $N.new; cd /; rm -rf "$W"
[ ! -f $N/etc/npmrc ] || { mkdir -p $N.new/etc; cp -a $N/etc/npmrc $N.new/etc/; }   # devbox: npm prefix /usr
[ "$($N.new/bin/node -v)" = "$WANT" ]

# 2. the live app's native addon under the new Node
if [ -d $APP ]; then
  (cd $APP && runuser -u splitty -- $N.new/bin/node -e "require('bcrypt').hashSync('x', 4)")
  log "bcrypt from $APP hashes under $WANT"
fi

# 3. swap
UNITS=$( (grep -l "$N/bin/" /etc/systemd/system/*.service 2>/dev/null || true) | xargs -r -n1 basename | tr '\n' ' ')
rollback() {
  log "FAILED: putting $CUR back"
  [ -z "$UNITS" ] || systemctl stop $UNITS || true
  if [ -d $N.prev-${CUR#v} ]; then rm -rf $N.failed; mv $N $N.failed; mv $N.prev-${CUR#v} $N; fi
  [ -z "$UNITS" ] || systemctl start $UNITS
  log "rolled back to $($N/bin/node -v); new one left in $N.failed"
}
trap rollback ERR
[ -z "$UNITS" ] || systemctl stop $UNITS
rm -rf $N.prev-${CUR#v}; mv $N $N.prev-${CUR#v}; mv $N.new $N
[ -z "$UNITS" ] || systemctl start $UNITS

# 4. checks
if [ -d $APP ]; then
  for i in $(seq 1 40); do curl -sf -o /dev/null --max-time 2 http://127.0.0.1:3000/health && break; sleep 1; done
  curl -sf -o /dev/null --max-time 5 http://127.0.0.1:3000/health
fi
for u in $UNITS; do [ "$(systemctl is-active "$u")" = active ]; done
[ "$($N/bin/node -v)" = "$WANT" ]; PATH=$N/bin:$PATH npm -v >/dev/null
trap - ERR
for d in $N.prev-*; do [ "$d" = $N.prev-${CUR#v} ] || rm -rf "$d"; done
log "done: $($N/bin/node -v), units: ${UNITS:-none}, rollback: $N.prev-${CUR#v}"
REMOTE
