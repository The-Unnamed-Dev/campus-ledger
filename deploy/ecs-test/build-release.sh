#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ! $1 =~ ^[0-9a-f]{40}$ || $2 != /* ]]; then
  echo "Usage: bash deploy/ecs-test/build-release.sh FULL_COMMIT NEW_ABSOLUTE_DIRECTORY" >&2
  exit 2
fi
if [[ $(id -u) -eq 0 || $(node --version) != v22.23.4 ]]; then
  echo "Build as an unprivileged user with Node.js 22.23.4." >&2
  exit 2
fi

commit=$1
stage=$2
git cat-file -e "${commit}^{commit}"
git merge-base --is-ancestor "$commit" origin/main
mkdir -- "$stage"
git archive "$commit" server admin | tar -xf - -C "$stage"
cd -- "$stage/server"
npm ci --include=dev --engine-strict --registry=https://registry.npmjs.org
npm run build
test -f dist/main.js
# 管理端 SPA 与后端同源托管在 /admin-console/：只产出静态文件，不引入服务端依赖。
cd -- "$stage/admin"
npm ci --engine-strict --registry=https://registry.npmjs.org
npm run build
test -f dist/index.html
printf '%s\n' "$commit" > ../REVISION
