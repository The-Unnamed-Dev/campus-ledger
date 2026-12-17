#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || ! $1 =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "Usage: bash deploy/ecs-test/check-admin-static.sh https://HOST[:PORT]" >&2
  exit 2
fi

base=$1

if ! curl --help all 2>/dev/null | grep -q -- '--http2'; then
  echo "curl does not support --http2 in this environment." >&2
  exit 2
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

extract_header() {
  local header_file=$1 name=$2
  awk -v target="${name,,}" '
    BEGIN { val = "" }
    {
      sub(/\r$/, "", $0)
      if ($0 ~ /^HTTP\//) { val = ""; next }
      idx = index($0, ":")
      if (idx > 0) {
        key = tolower(substr($0, 1, idx - 1))
        if (key == target) {
          rest = substr($0, idx + 1)
          sub(/^[ \t]+/, "", rest)
          val = (val == "" ? rest : val ", " rest)
        }
      }
    }
    END { print val }
  ' "$header_file"
}

assert_contains() {
  local actual=$1 needle=$2 label=$3
  if [[ ${actual,,} != *"${needle,,}"* ]]; then
    printf 'FAIL [%s]: expected "%s" to contain "%s"\n' "$label" "$actual" "$needle" >&2
    return 1
  fi
}

assert_not_contains() {
  local actual=$1 needle=$2 label=$3
  if [[ ${actual,,} == *"${needle,,}"* ]]; then
    printf 'FAIL [%s]: expected "%s" not to contain "%s"\n' "$label" "$actual" "$needle" >&2
    return 1
  fi
}

# 1. /admin-console -> 301 /admin-console/
meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
  --connect-timeout 5 --max-time 10 -I -D "$tmp/redir.hdr" -o /dev/null \
  -w '%{http_code} %{http_version}' "$base/admin-console")
code=${meta%% *}
ver=${meta#* }
loc=$(extract_header "$tmp/redir.hdr" "location")
if [[ $code != "301" || ! $loc =~ /admin-console/$ ]]; then
  printf 'FAIL [redirect]: status=%s http=%s location=%s\n' "$code" "$ver" "$loc" >&2
  exit 1
fi
printf 'PASS [redirect]: status=%s http=%s location=%s\n' "$code" "$ver" "$loc"

# 2. /admin-console/ HTML: HTTP/2, compressed (gzip/br), no-store
meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
  --connect-timeout 5 --max-time 10 --compressed -H 'Accept-Encoding: gzip, br' \
  -D "$tmp/html.hdr" -o "$tmp/index.html" -w '%{http_code} %{http_version} %{size_download}' \
  "$base/admin-console/")
read -r code ver html_gz_bytes <<<"$meta"
ct=$(extract_header "$tmp/html.hdr" "content-type")
ce=$(extract_header "$tmp/html.hdr" "content-encoding")
cc=$(extract_header "$tmp/html.hdr" "cache-control")
if [[ $code != "200" || ! $ver =~ ^2(\.|$) ]]; then
  printf 'FAIL [index.html]: status=%s http=%s\n' "$code" "$ver" >&2
  exit 1
fi
assert_contains "$ct" "text/html" "index.html content-type"
if [[ $ce != "gzip" && $ce != "br" ]]; then
  printf 'FAIL [index.html content-encoding]: got "%s", expected gzip or br\n' "$ce" >&2
  exit 1
fi
assert_contains "$cc" "no-store" "index.html cache-control"
printf 'PASS [index.html]: status=%s http=%s encoding=%s bytes=%s cache=%s\n' \
  "$code" "$ver" "$ce" "$html_gz_bytes" "$cc"

# 3. Extract hashed JS and optional CSS asset paths from index.html
mapfile -t js_assets < <(grep -oE '\./assets/[^"'\'' ]+\.js' "$tmp/index.html" | sort -u || true)
mapfile -t css_assets < <(grep -oE '\./assets/[^"'\'' ]+\.css' "$tmp/index.html" | sort -u || true)
if [[ ${#js_assets[@]} -eq 0 ]]; then
  echo 'FAIL [asset discovery]: no ./assets/*.js found in /admin-console/ index.html' >&2
  exit 1
fi

check_asset() {
  local rel=$1
  local path="/admin-console/${rel#./}"
  local slug
  slug=$(printf '%s' "$rel" | tr -c 'a-zA-Z0-9._-' '_')

  local head_meta head_code head_ver head_ce head_vary head_cc
  head_meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
    --connect-timeout 5 --max-time 10 -I -H 'Accept-Encoding: gzip, br' \
    -D "$tmp/$slug.head.hdr" -o /dev/null -w '%{http_code} %{http_version}' "$base$path")
  read -r head_code head_ver <<<"$head_meta"
  head_ce=$(extract_header "$tmp/$slug.head.hdr" "content-encoding")
  head_vary=$(extract_header "$tmp/$slug.head.hdr" "vary")
  head_cc=$(extract_header "$tmp/$slug.head.hdr" "cache-control")

  if [[ $head_code != "200" || ! $head_ver =~ ^2(\.|$) ]]; then
    printf 'FAIL [HEAD %s]: status=%s http=%s\n' "$path" "$head_code" "$head_ver" >&2
    return 1
  fi
  if [[ $head_ce != "gzip" && $head_ce != "br" ]]; then
    printf 'FAIL [HEAD %s content-encoding]: got "%s", expected gzip or br\n' "$path" "$head_ce" >&2
    return 1
  fi
  assert_contains "$head_vary" "Accept-Encoding" "HEAD $path vary"
  assert_contains "$head_cc" "max-age=31536000" "HEAD $path cache-control"
  assert_contains "$head_cc" "immutable" "HEAD $path cache-control"

  local gz_meta plain_meta gz_code gz_ver gz_bytes plain_code plain_ver plain_bytes gz_ce
  gz_meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
    --connect-timeout 5 --max-time 10 -H 'Accept-Encoding: gzip, br' \
    -D "$tmp/$slug.gz.hdr" -o /dev/null -w '%{http_code} %{http_version} %{size_download}' "$base$path")
  plain_meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
    --connect-timeout 5 --max-time 10 -H 'Accept-Encoding: identity' \
    -D "$tmp/$slug.plain.hdr" -o /dev/null -w '%{http_code} %{http_version} %{size_download}' "$base$path")
  read -r gz_code gz_ver gz_bytes <<<"$gz_meta"
  read -r plain_code plain_ver plain_bytes <<<"$plain_meta"
  gz_ce=$(extract_header "$tmp/$slug.gz.hdr" "content-encoding")

  if [[ $gz_code != "200" || $plain_code != "200" ]]; then
    printf 'FAIL [GET %s]: gz_code=%s plain_code=%s\n' "$path" "$gz_code" "$plain_code" >&2
    return 1
  fi
  if [[ $gz_ce != "gzip" && $gz_ce != "br" ]]; then
    printf 'FAIL [GET %s content-encoding]: got "%s"\n' "$path" "$gz_ce" >&2
    return 1
  fi
  if (( gz_bytes >= plain_bytes )); then
    printf 'FAIL [GET %s compression]: compressed=%s >= plain=%s\n' "$path" "$gz_bytes" "$plain_bytes" >&2
    return 1
  fi

  printf 'PASS [asset %s]: http=%s encoding=%s size=%s->%s vary=%s cache=%s\n' \
    "$path" "$head_ver" "$gz_ce" "$plain_bytes" "$gz_bytes" "$head_vary" "$head_cc"
}

assets=("${js_assets[@]}")
if [[ ${#css_assets[@]} -gt 0 ]]; then
  assets+=("${css_assets[@]}")
fi
for asset in "${assets[@]}"; do
  check_asset "$asset"
done

# 4. Missing asset must return 404 (not 200 index.html) and must not be immutable-cached
meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
  --connect-timeout 5 --max-time 10 --compressed -H 'Accept-Encoding: gzip, br' \
  -D "$tmp/missing.hdr" -o "$tmp/missing.body" -w '%{http_code} %{http_version}' \
  "$base/admin-console/assets/nope-12345.js")
read -r code ver <<<"$meta"
missing_cc=$(extract_header "$tmp/missing.hdr" "cache-control")
if [[ $code != "404" || ! $ver =~ ^2(\.|$) ]]; then
  printf 'FAIL [missing asset]: status=%s http=%s (expected 404 over HTTP/2)\n' "$code" "$ver" >&2
  exit 1
fi
if grep -q '<div id="root">' "$tmp/missing.body"; then
  echo 'FAIL [missing asset]: response body looks like index.html' >&2
  exit 1
fi
assert_not_contains "$missing_cc" "immutable" "missing asset cache-control"
assert_not_contains "$missing_cc" "max-age=31536000" "missing asset cache-control"
printf 'PASS [missing asset]: status=%s http=%s cache=%s\n' "$code" "$ver" "${missing_cc:-none}"

# 5. SPA route fallback returns 200 text/html with no-store
meta=$(curl --disable --silent --show-error --proto '=https' --http2 \
  --connect-timeout 5 --max-time 10 -H 'Accept-Encoding: identity' \
  -D "$tmp/spa.hdr" -o /dev/null -w '%{http_code} %{http_version}' \
  "$base/admin-console/users")
read -r code ver <<<"$meta"
spa_ct=$(extract_header "$tmp/spa.hdr" "content-type")
spa_cc=$(extract_header "$tmp/spa.hdr" "cache-control")
if [[ $code != "200" || ! $ver =~ ^2(\.|$) ]]; then
  printf 'FAIL [spa route]: status=%s http=%s\n' "$code" "$ver" >&2
  exit 1
fi
assert_contains "$spa_ct" "text/html" "spa route content-type"
assert_contains "$spa_cc" "no-store" "spa route cache-control"
printf 'PASS [spa route]: status=%s http=%s content-type=%s cache=%s\n' "$code" "$ver" "$spa_ct" "$spa_cc"
