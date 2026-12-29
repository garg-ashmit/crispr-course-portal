#!/bin/sh
# Runs once, on an empty data directory. Roles per DATABASES.txt rule 5:
#   content_migrate  owns the database and runs the migrations (job "migrate")
#   content_app      runtime role: grants come from the migrations (no DDL)
#   content_ro       read-only (admins, replicas later)
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<SQL
CREATE ROLE content_migrate LOGIN PASSWORD '${CONTENT_MIGRATE_PASSWORD}';
CREATE ROLE content_app     LOGIN PASSWORD '${CONTENT_APP_PASSWORD}';
CREATE ROLE content_ro      LOGIN PASSWORD '${CONTENT_RO_PASSWORD}';
CREATE DATABASE content OWNER content_migrate ENCODING 'UTF8' LC_COLLATE 'C.UTF-8' LC_CTYPE 'C.UTF-8' TEMPLATE template0;
REVOKE ALL ON DATABASE content FROM PUBLIC;
GRANT CONNECT ON DATABASE content TO content_app, content_ro;
SQL
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" -d content <<SQL
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO content_migrate;
SQL
echo "content database ready"
