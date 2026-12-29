#!/usr/bin/env bash
# Puts a backup into this installation and REPLACES what is in it.   ./restore.sh <backup folder> [<dump file>]      (newest dump by default)
# On an empty machine: ./setup.sh first, then this. Everybody has to sign in again.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
DIR="$(cd "${1:?usage: restore.sh <backup folder> [<dump file>]}" && pwd)"; D="${2:-$(ls -1 "$DIR"/db/*.dump | sort | tail -1)}"
[ "$(sha256sum < "$D" | cut -d' ' -f1)" = "$(cat "$D.sha256")" ] || { echo "the checksum of $D is wrong: nothing was changed" >&2; exit 1; }
n="$(psql_ -d content -c 'SELECT count(*) FROM uploads.uploads' </dev/null)"
if [ "$n" != 0 ] && [ "${REPLACE:-}" != yes ]; then echo "this installation holds $n uploads. To replace them: REPLACE=yes ./restore.sh ..." >&2; exit 1; fi
dc stop web workers >/dev/null
psql_ -d postgres >/dev/null <<SQL
DROP DATABASE content WITH (FORCE);
CREATE DATABASE content OWNER content_migrate ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
REVOKE ALL ON DATABASE content FROM PUBLIC;
GRANT CONNECT ON DATABASE content TO content_app, content_ro;
SQL
dc exec -T db pg_restore -U postgres -d content --exit-on-error < "$D"
dc run --rm -T --no-deps --user "$(id -u):$(id -g)" -v "$DIR:/backup:ro" web node dist/tools/files.js import /backup </dev/null
dc run --rm -T migrate </dev/null
dc up -d --wait web; dc up -d workers
echo "restored $(basename "$D"): $(psql_ -d content -c 'SELECT count(*) FROM uploads.uploads' </dev/null) uploads"
