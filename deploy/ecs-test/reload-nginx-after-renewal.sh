#!/bin/sh
set -eu

[ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/campus-ledger-ip ] || exit 0
/usr/sbin/nginx -t -q
/usr/bin/systemctl reload nginx.service
