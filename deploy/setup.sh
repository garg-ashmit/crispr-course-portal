#!/usr/bin/env bash
# From an empty machine to a running app, and again after every change of a setting or of the code. Safe to repeat.   ./setup.sh [<commit>]
#   <commit>  the pushed commit this folder came from; needed the first time and for new code. The image is built here (setup stage).
#             When IMAGE_REPO in .env is a registry (ghcr.io/...), nothing is built: releases come through release.sh.
# Every secret is made here, new, in deploy/.env (mode 600), and never shown.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
umask 077; touch .env; chmod 600 .env
add() { grep -q "^$1=" .env || echo "$1=$2" >> .env; }
hex() { openssl rand -hex "$1"; }
for k in POSTGRES_PASSWORD CONTENT_MIGRATE_PASSWORD CONTENT_APP_PASSWORD CONTENT_RO_PASSWORD GARAGE_ADMIN_TOKEN; do add "$k" "$(hex 24)"; done
add GARAGE_RPC_SECRET "$(hex 32)"; add S3_ACCESS_KEY "GK$(hex 12)"; add S3_SECRET_KEY "$(hex 32)"

missing=""; for k in PUBLIC_BASE_URL OIDC_ISSUER AMQP_URL; do [ -n "$(val $k)" ] || missing="$missing $k"; done
[ -z "$missing" ] || { echo "$P: secrets are ready. Still to be set with ./set-env.sh, then run this again:$missing"; exit 3; }
docker network inspect crisper-shared >/dev/null 2>&1 || { echo "$P: the network crisper-shared is missing: the message system comes first" >&2; exit 1; }

if [ -n "${1:-}" ]; then
  [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || { echo "$P: '$1' is not a commit" >&2; exit 2; }
  echo "$1" > ../DEPLOYED; sed -i '/^IMAGE_TAG=/d' .env; echo "IMAGE_TAG=$1" >> .env
fi
[ -n "$(val IMAGE_TAG)" ] || { echo "$P: give the commit: ./setup.sh <commit>" >&2; exit 2; }
repo="$(val IMAGE_REPO)"
case "$repo" in */*) ;; *) [ -z "${1:-}" ] || nice -n 19 docker compose -p "$P" build --quiet migrate workers;; esac

if [ -n "${1:-}" ]; then   # do both programs run on THIS processor? (a library built for newer ones dies here, before anything is changed)
  img="${repo:-content-portal}"
  docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 2g --tmpfs /tmp -v /work "$img-workers:$1" python -m content_workers.selftest </dev/null
  docker run --rm --network none --read-only --cap-drop ALL "$img:$1" node -e "import('/app/dist/content/service.js').then(()=>console.log('ok   web'),(e)=>{console.error(e);process.exit(1)})" </dev/null
fi

dc up -d --wait db garage
if garage_ status | grep "NO ROLE ASSIGNED" >/dev/null; then
  garage_ layout assign -z dc1 -c "${GARAGE_CAPACITY:-40G}" "$(garage_ node id -q | cut -d@ -f1)" >/dev/null; garage_ layout apply --version 1 >/dev/null
fi
garage_ key info "$P" >/dev/null 2>&1 || garage_ key import --yes -n "$P" "$(val S3_ACCESS_KEY)" "$(val S3_SECRET_KEY)" >/dev/null
for b in quarantine published; do
  garage_ bucket info "$b" >/dev/null 2>&1 || garage_ bucket create "$b" >/dev/null
  garage_ bucket allow --read --write "$b" --key "$P" >/dev/null
done
dc run --rm -T migrate </dev/null
if ! dc up -d --wait --wait-timeout 120 web; then
  echo "$P: the app did not start. Its last words:" >&2; dc logs --no-log-prefix --tail 5 web >&2; dc stop web workers >/dev/null 2>&1; exit 1
fi
dc up -d clamav workers              # the scanner needs some minutes to load; files wait until then
echo "$P: running at $(base_url) for $(val PUBLIC_BASE_URL). Now: ./check.sh"
