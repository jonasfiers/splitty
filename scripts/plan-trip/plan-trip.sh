#!/usr/bin/env bash
# plan-trip.sh: create a Splitty trip from a plan file. Run FROM devbox. (2026-12-01)
#
#   scripts/plan-trip/plan-trip.sh plan.json          on QA (CT116), the default
#   scripts/plan-trip/plan-trip.sh plan.json --prod   on production (CT104)
#
# Checks the plan on devbox first, then copies it and create-trip.js into the
# API's app dir on the container, runs it there (it needs the API's packages and
# env) and removes both files again. Plan format: README.md in this folder.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_ENV="$HERE/../deploy.env"
[ -f "$DEPLOY_ENV" ] || { echo "Missing scripts/deploy.env: copy scripts/deploy.env.example and fill it in." >&2; exit 2; }
# shellcheck source=/dev/null
. "$DEPLOY_ENV"

PLAN="${1:-}"
[ -f "$PLAN" ] || { echo "usage: $0 plan.json [--prod]" >&2; exit 2; }
CT=116; WHERE=QA
[ "${2:-}" = "--prod" ] && { CT=104; WHERE=production; }
APP=/opt/splitty-api-node24

node "$HERE/create-trip.js" --check "$PLAN"

pve() { ssh -o BatchMode=yes -o ConnectTimeout=15 "$PVE_SSH" "$@"; }
TAG="plan-trip-$$"
scp -q "$HERE/create-trip.js" "$PVE_SSH:/tmp/$TAG.js"
scp -q "$PLAN" "$PVE_SSH:/tmp/$TAG.json"
pve "pct push $CT /tmp/$TAG.js $APP/.$TAG.js && pct push $CT /tmp/$TAG.json /tmp/$TAG.json; rm -f /tmp/$TAG.js /tmp/$TAG.json"
echo "==> creating on $WHERE (CT$CT)"
pve "pct exec $CT -- bash -c 'cd $APP && /opt/node24/bin/node .$TAG.js /tmp/$TAG.json; rc=\$?; rm -f .$TAG.js /tmp/$TAG.json; exit \$rc'"
