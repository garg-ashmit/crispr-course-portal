#!/usr/bin/env bash
# Sets ONE value in deploy/.env (mode 600) without showing it.      ./set-env.sh AMQP_URL            asks, typing is hidden
#                                                                    printf %s "$X" | ./set-env.sh X  reads it from a pipe
# Then ./setup.sh applies it.
set -euo pipefail
cd "$(dirname "$0")"
key="${1:?usage: set-env.sh NAME}"
[[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "only the NAME of the setting (capital letters), never its value: a command line can be read by others" >&2; exit 2; }
if [ -t 0 ]; then read -r -s -p "Value for $key (hidden): " val; echo; else val="$(cat)"; fi
if [[ "$val" == *\'* || "$val" == *'$'* || "$val" =~ [[:cntrl:]] ]]; then echo "the value has a quote, a dollar sign or an invisible character: nothing was saved" >&2; exit 2; fi
umask 077; touch .env; tmp="$(mktemp ./.env.XXXXXX)"
{ grep -v "^$key=" .env || true; [ -z "$val" ] || printf "%s='%s'\n" "$key" "$val"; } > "$tmp"
mv "$tmp" .env; chmod 600 .env
echo "$key saved (${#val} characters)"
