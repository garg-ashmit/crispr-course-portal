#!/usr/bin/env bash
# LAPTOP ONLY, never on a server: the whole portal at http://localhost:18100 for a person who wants to try it, with three stand-in people, a virus scanner and sample files. Podman, one pod "cp-try".
#   ./try.sh start     build and start (again after a restart of the laptop); uploads stay        ./try.sh stop      stop, uploads stay
#   ./try.sh delete student     as if Crispr One had deleted this person (or teacher)             ./try.sh remove    delete everything of this test
set -euo pipefail
cd "$(dirname "$0")"; P="${TRY_NAME:-cp-try}"; PORT="${TRY_PORT:-18100}"; LOGIN="${TRY_LOGIN_PORT:-18181}"; umask 077      # TRY_...: for a second copy
image() { sed -n "s|^ *image:.*\(docker.io/$1[^ ]*\).*|\1|p" ../docker-compose.yml stand-ins.yml | head -1; }
run() { local n="$1"; shift; podman run -d --name "$P-$n" --pod "$P" --security-opt no-new-privileges --log-opt max-size=5m "$@" >/dev/null; }
until_ok() { local what="$1" s="$2"; shift 2; for _ in $(seq "$s"); do "$@" >/dev/null 2>&1 && return; sleep 1; done; echo "$what did not start: podman logs $P-$what" >&2; exit 1; }
garage() { podman exec -e RUST_LOG=warn "$P-garage" /garage "$@"; }
stop() { podman pod rm -f -t 20 "$P" >/dev/null 2>&1 || true; }

case "${1:-}" in
stop) stop; echo "stopped; the uploads are kept"; exit;;
remove) stop; podman volume rm -f $P-pg $P-meta $P-data $P-clam $P-work >/dev/null; rm -rf .env samples; echo "removed"; exit;;
delete) case "${2:-}" in student) n=1;; teacher) n=2;; *) echo "student or teacher" >&2; exit 2;; esac
  podman exec "$P-workers" python -c "import pika,json,uuid; c=pika.BlockingConnection(pika.URLParameters('amqp://stand-in:stand-in@localhost/')).channel(); c.basic_publish('crisper.events','user.deleted',json.dumps({'id':str(uuid.uuid4()),'type':'user.deleted','version':1,'occurred_at':'2026-01-29T00:00:00Z','producer':'crisper-one','data':{'user_id':'00000000-0000-4000-8000-00000000000$n'}}).encode())"
  echo "the message is sent; the portal needs a few seconds"; exit;;
start) ;;
*) sed -n '2,4p' "$0"; exit 2;;
esac

nice podman build -q --format docker -t $P-web ../.. >/dev/null 2>&1; nice podman build -q --format docker -t $P-workers ../../workers >/dev/null 2>&1
if [ ! -s .env ]; then for k in PG:24 RPC:32 ADMIN:24 S3:32; do echo "${k%:*}=$(openssl rand -hex "${k#*:}")"; done > .env; echo "KEY=GK$(openssl rand -hex 12)" >> .env; fi
. ./.env
stop
podman pod create --name "$P" -p "127.0.0.1:$PORT:3000" -p "127.0.0.1:$LOGIN:$LOGIN" >/dev/null
pg="$(image library/postgres)"
run db --memory 384m -e POSTGRES_PASSWORD="$PG" -e CONTENT_MIGRATE_PASSWORD="$PG" -e CONTENT_APP_PASSWORD="$PG" -e CONTENT_RO_PASSWORD="$PG" -v $P-pg:/var/lib/postgresql/data -v "$PWD/../db-init.sh:/docker-entrypoint-initdb.d/10-init.sh:ro,z" "$pg"
run garage --memory 256m -e GARAGE_RPC_SECRET="$RPC" -e GARAGE_ADMIN_TOKEN="$ADMIN" -v "$PWD/../garage.toml:/etc/garage.toml:ro,z" -v $P-meta:/var/lib/garage/meta -v $P-data:/var/lib/garage/data "$(image dxflrs/garage)"
run mq --memory 512m "$(image library/rabbitmq)"
# signatures come from database.clamav.net at the first start
run clamav --memory 2g --entrypoint /init-unprivileged --user clamav -v "$PWD/../clamd.conf:/etc/clamav/clamd.conf:ro,z" -v $P-clam:/var/lib/clamav "$(image clamav/clamav)"
run people --memory 128m --no-healthcheck -e PORTAL="http://localhost:$PORT" -e LOGIN_PORT="$LOGIN" -v "$PWD/people.mjs:/app/people.mjs:ro,z" $P-web node people.mjs

until_ok db 60 podman exec $P-db psql -h 127.0.0.1 -U postgres -d content -c 'SELECT 1'
until_ok garage 60 garage status
if garage status | grep "NO ROLE ASSIGNED" >/dev/null; then garage layout assign -z dc1 -c 5G "$(garage node id -q | cut -d@ -f1)" >/dev/null; garage layout apply --version 1 >/dev/null; fi
garage key info "$P" >/dev/null 2>&1 || garage key import --yes -n "$P" "$KEY" "$S3" >/dev/null
for b in quarantine published; do garage bucket info $b >/dev/null 2>&1 || garage bucket create $b >/dev/null; garage bucket allow --read --write $b --key "$P" >/dev/null; done
until_ok mq 120 podman exec $P-mq rabbitmq-diagnostics -q check_port_connectivity
AMQP="$(RUNTIME=podman BROKER_CONTAINER=$P-mq BROKER_ADDRESS=localhost:5672 RETRY_MS=5000 ./broker-user.sh)"
podman run --rm --pod "$P" -e DATABASE_MIGRATE_URL="postgres://content_migrate:$PG@localhost:5432/content" $P-web node node_modules/node-pg-migrate/bin/node-pg-migrate.js -m migrations --migration-file-language sql --database-url-var DATABASE_MIGRATE_URL --no-verbose up >/dev/null

common=(-e DATABASE_URL="postgres://content_app:$PG@localhost:5432/content" -e S3_ENDPOINT=http://localhost:3900 -e S3_ACCESS_KEY="$KEY" -e S3_SECRET_KEY="$S3" -e AMQP_URL="$AMQP" -e CLAMAV_HOST=127.0.0.1 --read-only --tmpfs /tmp --cap-drop ALL)
run web --memory 384m "${common[@]}" -e APP_ENV=laptop -e PUBLIC_BASE_URL="http://localhost:$PORT" -e OIDC_ISSUER="http://localhost:$LOGIN" -e OIDC_AUDIENCE=urn:crisper:api -e PREP_MODE=workers -e LEDGER_MODE=stub \
  ${TRY_WEB_ENV:-} -e NOTICE="Test on the laptop: only sample files, everything here is deleted afterwards." $P-web
# the scanner may need minutes at the first start: many tries, five seconds apart
run workers --memory 2500m --no-healthcheck "${common[@]}" -v $P-work:/work:U -e PORT=3100 -e MAX_ATTEMPTS=200 -e OCR_PARALLEL=2 -e SANDBOX_MEMORY_BYTES=1610612736 -e SLOW_LANE_MIN_FREE_MEMORY=400000000 -e SLOW_LANE_MAX_LOAD_PERCENT=1000 -e SLOW_LANE_MAX_DISK_PERCENT=98 $P-workers
until_ok web 60 curl -fsS "http://localhost:$PORT/readyz"
echo "waiting for the virus scanner (minutes at the first start)"
until_ok clamav 900 podman exec $P-clamav sh -c '[ "$(echo PING | nc -w 5 127.0.0.1 3310)" = PONG ]'
mkdir -p samples
podman run --rm --network none -v "$PWD/samples.py:/samples.py:ro,z" $P-workers python -I /samples.py | tar -x -C samples
echo "ready: http://localhost:$PORT      sample files: $PWD/samples"
