#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 || ! $1 =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "Usage: bash deploy/ecs-test/check-https.sh https://HOST[:PORT] [200|503]" >&2
  exit 2
fi
base=$1
expected=${2:-200}
if [[ $expected != 200 && $expected != 503 ]]; then
  echo "Expected readiness status must be 200 or 503." >&2
  exit 2
fi

probe() {
  local path=$1 want=$2 status
  status=$(curl --disable --silent --show-error --proto '=https' \
    --connect-timeout 5 --max-time 10 --output /dev/null --write-out '%{http_code}' "$base/$path")
  printf '%s %s\n' "$path" "$status"
  if [[ $status != "$want" ]]; then
    printf 'Expected %s for %s.\n' "$want" "$path" >&2
    return 1
  fi
}

probe healthz 200
probe readyz "$expected"
