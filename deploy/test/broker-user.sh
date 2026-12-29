#!/usr/bin/env bash
# LAPTOP AND CI ONLY. What the operator makes on a real broker, for this app on the stand-in broker: the queues, exchanges and bindings of
# RUNBOOK.txt (BROKER), and the user, who may create NOTHING. Prints AMQP_URL.      RETRY_MS: shorter pauses for tests
set -euo pipefail
c="${BROKER_CONTAINER:-cp-stand-ins-rabbitmq-1}"; ctl() { "${RUNTIME:-docker}" exec -i "$c" rabbitmqctl -q "$@" >/dev/null; }
exchange() { echo "{\"vhost\":\"/\",\"name\":\"$1\",\"type\":\"$2\",\"durable\":true,\"auto_delete\":false,\"internal\":false,\"arguments\":{}}"; }
queue() { echo "{\"vhost\":\"/\",\"name\":\"$1\",\"durable\":true,\"auto_delete\":false,\"arguments\":{${2:-}}}"; }
bind() { echo "{\"vhost\":\"/\",\"source\":\"$1\",\"destination\":\"$2\",\"destination_type\":\"queue\",\"routing_key\":\"$3\",\"arguments\":{}}"; }
dead() { echo "\"x-dead-letter-exchange\":\"$1\",\"x-dead-letter-routing-key\":\"$2\""; }
# one listener: <queue> <event> <waiting time in ms>
exchanges="$(exchange crisper.events topic),$(exchange crisper.dlx topic)"; queues=""; bindings=""
while read -r q event ms; do
  retry="${q%%.*}.retry"; exchanges+=",$(exchange "$retry" direct)"
  queues+=",$(queue "$q" "$(dead crisper.dlx "$q.dead")"),$(queue "$q.retry" "\"x-message-ttl\":$ms,$(dead "$retry" "$q")"),$(queue "$q.dlq")"
  bindings+=",$(bind crisper.events "$q" "$event"),$(bind crisper.dlx "$q.dlq" "$q.dead"),$(bind "$retry" "$q.retry" "$q.retry"),$(bind "$retry" "$q" "$q")"
done <<EOF
content-portal.events user.deleted ${RETRY_MS:-30000}
content-workers.upload-received upload.received ${RETRY_MS:-60000}
EOF
"${RUNTIME:-docker}" exec -i "$c" sh -c 'cat > /tmp/queues.json' <<<"{\"exchanges\":[$exchanges],\"queues\":[${queues#,}],\"bindings\":[${bindings#,}]}"
ctl import_definitions /tmp/queues.json </dev/null
pw="$(openssl rand -hex 16)"; none='^(?!)'
ctl add_user content-portal "$pw" 2>/dev/null || ctl change_password content-portal "$pw"
ctl set_topic_permissions -p / content-portal crisper.events '^(upload\.(received|approved|rejected|prepared|failed))$' "$none"
ctl set_permissions -p / content-portal "$none" '^(crisper\.events|content-portal\.retry|content-workers\.retry)$' '^(content-portal\.events|content-workers\.upload-received)(\.retry|\.dlq)?$'
# somebody else on the broker, for sending a test event as Crispr One would
ctl add_user stand-in stand-in 2>/dev/null || true; ctl set_permissions -p / stand-in '.*' '.*' '.*'
echo "amqp://content-portal:$pw@${BROKER_ADDRESS:-crisper-broker:5672}/"
