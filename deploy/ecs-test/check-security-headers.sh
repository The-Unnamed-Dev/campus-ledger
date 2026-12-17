#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || ! $1 =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "Usage: bash deploy/ecs-test/check-security-headers.sh https://HOST[:PORT]" >&2
  exit 2
fi

base=$1
declare -A seen_request_ids=()

if ! curl --help http 2>/dev/null | grep -Fq -- '--http2'; then
  echo "curl does not support --http2 in this environment." >&2
  exit 2
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

extract_headers() {
  local header_file=$1 name=$2
  awk -v target="${name,,}" '
    BEGIN { count = 0; val = "" }
    {
      sub(/\r$/, "", $0)
      if ($0 ~ /^HTTP\//) { count = 0; val = ""; next }
      idx = index($0, ":")
      if (idx > 0) {
        key = tolower(substr($0, 1, idx - 1))
        if (key == target) {
          rest = substr($0, idx + 1)
          sub(/^[ \t]+/, "", rest)
          count += 1
          val = (val == "" ? rest : val " | " rest)
        }
      }
    }
    END { printf "%d\t%s\n", count, val }
  ' "$header_file"
}

check_csp_directives() {
  local csp_val=$1 mode=$2 label=$3
  local -a raw_parts=()
  IFS=';' read -r -a raw_parts <<<"$csp_val"

  local has_frame_none=0 has_default_self=0 has_default_none=0
  local has_script_self=0 has_style_policy=0

  local part trimmed
  for part in "${raw_parts[@]}"; do
    trimmed=$(printf '%s' "$part" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/[[:space:]]+/ /g')
    [[ -z $trimmed ]] && continue

    if [[ $trimmed == "frame-ancestors 'none'" ]]; then
      has_frame_none=1
    elif [[ $trimmed == "default-src 'self'" ]]; then
      has_default_self=1
    elif [[ $trimmed == "default-src 'none'" ]]; then
      has_default_none=1
    elif [[ $trimmed == "style-src 'self' 'unsafe-inline'" ]]; then
      has_style_policy=1
    fi

    if [[ $trimmed == script-src\ * || $trimmed == "script-src" ]]; then
      if [[ $trimmed == *"'unsafe-inline'"* || $trimmed == *"'unsafe-eval'"* ]]; then
        printf 'FAIL [%s]: unsafe script-src directive "%s"\n' "$label" "$trimmed" >&2
        return 1
      fi
      if [[ $trimmed != "script-src 'self'" ]]; then
        printf 'FAIL [%s]: unexpected script-src directive "%s"\n' "$label" "$trimmed" >&2
        return 1
      fi
      has_script_self=1
    fi
  done

  if (( has_frame_none != 1 )); then
    printf 'FAIL [%s]: CSP missing frame-ancestors '\''none'\'' (got "%s")\n' "$label" "$csp_val" >&2
    return 1
  fi

  if [[ $mode == "spa" ]]; then
    if (( has_default_self != 1 || has_script_self != 1 || has_style_policy != 1 )); then
      printf 'FAIL [%s]: SPA CSP missing required directives (got "%s")\n' "$label" "$csp_val" >&2
      return 1
    fi
  else
    if (( has_default_none != 1 )); then
      printf 'FAIL [%s]: API/asset CSP missing default-src '\''none'\'' (got "%s")\n' "$label" "$csp_val" >&2
      return 1
    fi
  fi
}

check_endpoint() {
  local method=$1 path=$2 expected_status=$3 csp_mode=$4
  local slug
  slug=$(printf '%s_%s' "$method" "$path" | tr -c 'a-zA-Z0-9._-' '_')
  local hdr="$tmp/$slug.hdr"
  local body="$tmp/$slug.body"

  local meta code ver
  if [[ $method == "HEAD" ]]; then
    meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
      --connect-timeout 5 --max-time 10 -I -H 'Accept-Encoding: gzip, br' \
      -D "$hdr" -o /dev/null -w '%{http_code} %{http_version}' "$base$path")
  else
    meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
      --connect-timeout 5 --max-time 10 --compressed -H 'Accept-Encoding: gzip, br' \
      -D "$hdr" -o "$body" -w '%{http_code} %{http_version}' "$base$path")
  fi
  read -r code ver <<<"$meta"

  if [[ $code != "$expected_status" || ! $ver =~ ^2(\.|$) ]]; then
    printf 'FAIL [%s %s]: status=%s (expected %s) http=%s\n' "$method" "$path" "$code" "$expected_status" "$ver" >&2
    return 1
  fi

  local xpb_line xpb_count
  xpb_line=$(extract_headers "$hdr" "x-powered-by")
  xpb_count=${xpb_line%%$'\t'*}
  if (( xpb_count != 0 )); then
    printf 'FAIL [%s %s]: X-Powered-By present (%s)\n' "$method" "$path" "${xpb_line#*$'\t'}" >&2
    return 1
  fi

  local rid_line rid_count rid_val
  rid_line=$(extract_headers "$hdr" "x-request-id")
  rid_count=${rid_line%%$'\t'*}
  rid_val=${rid_line#*$'\t'}
  if (( rid_count != 1 )) || [[ ! $rid_val =~ ^[0-9a-f]{32}$ ]]; then
    printf 'FAIL [%s %s]: expected one 32-digit lowercase hex X-Request-Id\n' "$method" "$path" >&2
    return 1
  fi
  if [[ -n ${seen_request_ids[$rid_val]:-} ]]; then
    printf 'FAIL [%s %s]: duplicate X-Request-Id (also used by %s)\n' "$method" "$path" "${seen_request_ids[$rid_val]}" >&2
    return 1
  fi
  seen_request_ids[$rid_val]="$method $path"

  local hsts_line hsts_count hsts_val
  hsts_line=$(extract_headers "$hdr" "strict-transport-security")
  hsts_count=${hsts_line%%$'\t'*}
  hsts_val=${hsts_line#*$'\t'}
  if (( hsts_count != 1 )) || [[ ${hsts_val,,} != *"max-age=31536000"* ]]; then
    printf 'FAIL [%s %s]: invalid HSTS count=%s value="%s"\n' "$method" "$path" "$hsts_count" "$hsts_val" >&2
    return 1
  fi

  local csp_line csp_count csp_val
  csp_line=$(extract_headers "$hdr" "content-security-policy")
  csp_count=${csp_line%%$'\t'*}
  csp_val=${csp_line#*$'\t'}
  if (( csp_count != 1 )); then
    printf 'FAIL [%s %s]: invalid CSP count=%s value="%s"\n' "$method" "$path" "$csp_count" "$csp_val" >&2
    return 1
  fi

  check_csp_directives "$csp_val" "$csp_mode" "$method $path"

  printf 'PASS [%s %s]: status=%s http=%s reqId=%s hsts=ok csp=%s\n' \
    "$method" "$path" "$code" "$ver" "$rid_val" "$csp_mode"
}

check_endpoint "GET" "/healthz" "200" "api"
check_endpoint "GET" "/readyz" "200" "api"
check_endpoint "HEAD" "/admin" "302" "api"
check_endpoint "HEAD" "/admin-console" "301" "api"
check_endpoint "GET" "/admin-console/" "200" "spa"

js_rel=$(grep -oE '\./assets/[^"'\'' ]+\.js' "$tmp/GET__admin-console_.body" | head -n 1 || true)
if [[ -z $js_rel ]]; then
  echo 'FAIL [asset discovery]: no ./assets/*.js found in /admin-console/ HTML' >&2
  exit 1
fi
js_path="/admin-console/${js_rel#./}"

check_endpoint "HEAD" "$js_path" "200" "api"
check_endpoint "GET" "/admin-console/assets/nope-12345.js" "404" "api"
check_endpoint "HEAD" "/admin/users" "401" "api"
