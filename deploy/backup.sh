#!/usr/bin/env bash
# Database and stored files into one folder.   ./backup.sh        folder: BACKUP_DIR in .env, else ~/backups/content-portal
#   db/<time>.dump     a full dump, KEEP_DAYS (14) of them, each one test-read. Without sign-in sessions.
#   files/, files.tsv  one copy of every stored file with its checksum; only new and changed files are copied.
#                      A file that was deleted in the app is deleted here KEEP_DAYS later (gone.tsv has the days). An older dump may name files that are not here any more.
# Names of students are inside: folder mode 700. NOT inside: deploy/.env. A new machine makes new secrets; nothing in the backup needs the old ones.
set -euo pipefail
cd "$(dirname "$0")"; . ./lib.sh
DIR="$(val BACKUP_DIR)"; DIR="${DIR:-$HOME/backups/content-portal}"; umask 077; mkdir -p "$DIR/db"
D="$DIR/db/$(date -u +%Y%m%dT%H%M%SZ).dump"
dc exec -T db pg_dump -U postgres -Fc --exclude-table-data=ops.web_sessions --exclude-table-data=ops.login_states content </dev/null > "$D.part"
dc exec -T db pg_restore --list < "$D.part" >/dev/null
mv "$D.part" "$D"; sha256sum < "$D" | cut -d' ' -f1 > "$D.sha256"
# after the dump: every file the dump knows is then in the copy
dc run --rm -T --no-deps --user "$(id -u):$(id -g)" -e KEEP_DAYS="${KEEP_DAYS:-14}" -v "$DIR:/backup" web node dist/tools/files.js export /backup </dev/null
find "$DIR/db" -type f -mtime +"${KEEP_DAYS:-14}" -delete
echo "backup ok: $D ($(du -h "$D" | cut -f1)), whole folder $(du -sh "$DIR" | cut -f1)"
