#!/usr/bin/env bash
# Is everything as it should be? Prints one line per check, ends with 0 only when all are good.   ./check.sh [--wait]   (--wait: up to 15 minutes for the scanner)
set -uo pipefail
# grep without -q: with pipefail, a grep that stops at the first hit makes curl fail now and then
cd "$(dirname "$0")"; . ./lib.sh
bad=0; is() { if eval "$2" >/dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi; }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$(dc ps -q "$1")"; }
all="db garage web clamav workers"
settled() { local x; for x in $all; do [ "$(health $x)" = healthy ] || return 1; done; dc exec -T workers python -c "import urllib.request as u; u.urlopen('http://127.0.0.1:3000/readyz')" >/dev/null 2>&1; }
if [ "${1:-}" = --wait ]; then for _ in $(seq 180); do settled && break; sleep 5; done; fi
for s in $all; do is "$s is healthy" "[ \"\$(health $s)\" = healthy ]"; done
is "web is alive (/healthz)" "curl -fsS -m 5 $(base_url)/healthz"
is "web reaches its database (/readyz)" ready
is "metrics answer (/metrics)" "curl -fsS -m 5 $(base_url)/metrics | grep ^outbox_pending"
is "workers reach the broker and the database" "dc exec -T workers python -c \"import urllib.request as u; u.urlopen('http://127.0.0.1:3000/readyz')\""
is "web listens to the broker (user.deleted)" "curl -fsS -m 5 $(base_url)/metrics | grep -x 'events_consumer_connected 1'"
is "every event was sent" "curl -fsS -m 5 $(base_url)/metrics | grep -x 'outbox_pending 0'"
is "the login server answers" "dc exec -T web node -e \"import('/app/dist/auth/oidc.js').then(m=>m.discover(process.env.OIDC_ISSUER,process.env.OIDC_BACKCHANNEL_URL||undefined)).then(()=>process.exit(0),()=>process.exit(1))\""
want="$(val BIND_ADDR)"; want="${want:-127.0.0.1}:18100"
is "one port is published, on $want" "[ \"\$(docker ps --filter label=com.docker.compose.project=$P --format '{{.Ports}}' | grep -oE '[^ ,]+->' | sort -u)\" = '$want->' ]"
safe() { # one container: prints what is wrong with it
  local c=$1 got
  docker top "$c" -eo pid,uid | awk 'NR > 1 && $2 == 0 { print "a process runs as root"; exit }'
  got="$(docker inspect -f 'readonly={{.HostConfig.ReadonlyRootfs}} privileged={{.HostConfig.Privileged}} drop={{.HostConfig.CapDrop}} add={{if .HostConfig.CapAdd}}yes{{else}}no{{end}} memory={{.HostConfig.Memory}} cpu={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} net={{.HostConfig.NetworkMode}}' "$c" 2>&1)"
  case "$got" in "readonly=true privileged=false drop=[ALL] add=no memory="[1-9]*" cpu="[1-9]*" pids="[1-9]*" net=content-portal_"*) ;; *) echo "$got";; esac
}
for c in $(dc ps -q); do
  n="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$c")"; wrong="$(safe "$c" 2>&1)"
  is "$n: not root, read-only, no rights, limited${wrong:+: $wrong}" "[ -z \"\$wrong\" ]"
done
is "only one user can read .env" "[ \"\$(stat -c %a .env)\" = 600 ]"
[ $bad = 0 ] && echo "ALL GOOD ($(cat ../DEPLOYED 2>/dev/null || val IMAGE_TAG))" || echo "SOMETHING IS WRONG: docker compose -p $P logs <name>"
exit $bad
