#!/usr/bin/env bash
# Release script , for a person or a deploy program:  deploy/release.sh <new_tag> <previous_tag|none>
#   - idempotent: running it again for the tag that is already live and ready does nothing and exits 0
#   - pulls ghcr.io/<account>/content-portal:<new_tag> (IMAGE_REPO in deploy/.env), sets IMAGE_TAG, runs the migrate service,
#     starts the app, and exits 0 ONLY when /readyz answers on the published address (BIND_ADDR)
#   - the agent rolls back by calling this script again with the previous tag, so migrations must be backward compatible
#     (add first, remove later)
# It never reads pass.txt, never restarts the Docker daemon, and only touches the "content-portal" compose project.
set -euo pipefail
NEW="${1:?usage: release.sh <new_tag> <previous_tag|none>}"
PREV="${2:-none}"
[[ "$NEW" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || { echo "release: invalid tag '$NEW'" >&2; exit 2; }
cd "$(dirname "$0")"; . ./lib.sh
WAIT_SECONDS="${WAIT_SECONDS:-90}"
log() { echo "release[$NEW]: $*"; }
[ -f .env ] || { echo "release: deploy/.env is missing" >&2; exit 2; }
IMAGE_REPO="$(val IMAGE_REPO)"
[ -n "$IMAGE_REPO" ] || { echo "release: IMAGE_REPO is not set in deploy/.env (e.g. ghcr.io/<account>/content-portal)" >&2; exit 2; }

dc() { docker compose -p "$P" "$@" </dev/null; }

# Already live and healthy? Then there is nothing to do.
if [ "$(dc ps --format '{{.Image}}' web 2>/dev/null | head -1)" = "$IMAGE_REPO:$NEW" ] && ready; then
  log "already running and ready"
  exit 0
fi

# The compose files of this release (tag = commit hash): only when the app directory is a git clone. Otherwise they stay as deployed.
if [ -d ../.git ]; then
  if [ "${RELEASE_REEXEC:-}" != "$NEW" ]; then
    git -C .. fetch --quiet origin && git -C .. checkout --quiet --detach "$NEW" || { echo "release: cannot check out $NEW" >&2; exit 1; }
    RELEASE_REEXEC="$NEW" exec bash ./release.sh "$NEW" "$PREV"     # continue with the script that belongs to this release
  fi
fi

log "pulling $IMAGE_REPO:$NEW (previous: $PREV)"
docker pull "$IMAGE_REPO:$NEW" </dev/null          # a failed pull leaves everything as it was
docker pull "$IMAGE_REPO-workers:$NEW" </dev/null
log "checking the workers image on this machine"      # same limits as in docker-compose.yml; see content_workers/selftest.py
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --memory 2g --tmpfs /tmp -v /work \
  "$IMAGE_REPO-workers:$NEW" python -m content_workers.selftest </dev/null

if grep -q '^IMAGE_TAG=' .env; then sed -i "s|^IMAGE_TAG=.*|IMAGE_TAG=$NEW|" .env; else echo "IMAGE_TAG=$NEW" >> .env; fi

log "migrating"
dc run --rm -T migrate
log "starting the app"
dc up -d --wait web
[ -d ../.git ] || echo "$NEW" > ../DEPLOYED
dc up -d clamav workers          # not waited for: the scanner needs minutes to load, uploads simply queue until it is ready

for _ in $(seq 1 $((WAIT_SECONDS / 2))); do
  if ready; then log "ready"; exit 0; fi
  sleep 2
done
echo "release[$NEW]: the app did not become ready within ${WAIT_SECONDS}s" >&2
exit 1
