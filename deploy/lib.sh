# Shared by the scripts of this folder. Only ever touches the compose project "content-portal".
P=content-portal
val() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1 | sed "s/^'\(.*\)'\$/\1/"; }
dc() { docker compose -p "$P" "$@"; }
base_url() { local a; a="$(val BIND_ADDR)"; echo "http://${a:-127.0.0.1}:18100"; }
ready() { curl -fsS -m 5 "$(base_url)/readyz" >/dev/null 2>&1; }
psql_() { dc exec -T db psql -U postgres -v ON_ERROR_STOP=1 -At "$@"; }
garage_() { dc exec -T -e RUST_LOG=warn garage /garage "$@" </dev/null; }
