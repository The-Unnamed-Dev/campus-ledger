#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'Backup: %s\n' "$1" >&2; exit 1; }

[[ $EUID == 0 ]] || fail 'run as root'
mode=scheduled
if [[ $# == 1 && $1 == --maintenance ]]; then
    mode=maintenance
elif [[ $# == 1 && $1 == --worker ]]; then
    mode=worker
elif [[ $# == 1 && $1 == --recover-worker ]]; then
    mode=recover
elif (( $# != 0 )); then
    fail 'usage: bash backup.sh [--maintenance|--worker|--recover-worker]'
fi
[[ ${LEDGER_BACKUP_ENV:-} == test || ${LEDGER_BACKUP_ENV:-} == production ]] || fail 'invalid environment'
[[ ${LEDGER_BACKUP_APP:-} =~ ^campus-ledger-[a-z0-9-]+\.service$ ]] || fail 'invalid app unit'
lock_parent=$(dirname -- "$LEDGER_BACKUP_LOCK")
[[ $lock_parent = /run/lock/campus-ledger-* && -d $lock_parent && ! -L $lock_parent && $(stat -c '%u:%a' -- "$lock_parent") == 0:700 ]] || fail 'maintenance lock directory must be root-only'
[[ ! -L $LEDGER_BACKUP_LOCK ]] || fail 'maintenance lock must not be a link'
resume_marker="${LEDGER_BACKUP_LOCK}.worker-resume"
if [[ $mode != maintenance ]]; then
    exec 9>>"$LEDGER_BACKUP_LOCK"
else
    [[ -f $LEDGER_BACKUP_LOCK && -e /proc/$$/fd/9 ]] || fail 'maintenance requires inherited lock on fd 9'
    [[ $(stat -Lc '%d:%i' -- /proc/$$/fd/9) == "$(stat -c '%d:%i' -- "$LEDGER_BACKUP_LOCK")" ]] || fail 'inherited fd 9 is not the configured lock'
fi
resume_worker_source() {
    [[ -f $resume_marker && ! -L $resume_marker && $(cat -- "$resume_marker") == "$LEDGER_BACKUP_APP" ]] || return 1
    timeout --foreground --kill-after=5s 100s systemctl start "$LEDGER_BACKUP_APP" &&
        systemctl is-active --quiet "$LEDGER_BACKUP_APP" && rm -- "$resume_marker"
}
if [[ $mode == recover ]]; then
    [[ -e $resume_marker || -L $resume_marker ]] || exit 0
    flock -w 10 9 || fail 'cannot recover source while another maintenance operation holds the lock'
    [[ -e $resume_marker || -L $resume_marker ]] || exit 0
    resume_worker_source || fail 'worker source restart failed; recovery marker retained'
    exit 0
fi
flock -n 9 || fail 'another maintenance operation holds the lock'
[[ ! -e $resume_marker && ! -L $resume_marker ]] || fail 'recover the source service before running another backup'

[[ ${LEDGER_BACKUP_AUTH_KEY_REF:-} =~ ^[a-zA-Z0-9._:-]{1,128}$ ]] || fail 'invalid auth keyring reference'
[[ ${LEDGER_MYSQL_SCHEMA:-} =~ ^[a-zA-Z0-9_]{1,64}$ ]] || fail 'invalid schema'
[[ ${LEDGER_MYSQL_UUID:-} =~ ^[a-f0-9-]{36}$ ]] || fail 'invalid instance UUID'
[[ ${LEDGER_GPG_RECIPIENT:-} =~ ^[a-fA-F0-9]{40}$ ]] || fail 'invalid encryption recipient fingerprint'
[[ $LEDGER_BACKUP_DIR = /* && -d $LEDGER_BACKUP_DIR && ! -L $LEDGER_BACKUP_DIR ]] || fail 'backup directory unavailable'
[[ $(stat -c '%u:%a' -- "$LEDGER_BACKUP_DIR") == 0:700 ]] || fail 'backup directory must be root-only'
[[ -f $LEDGER_MYSQL_CNF && ! -L $LEDGER_MYSQL_CNF && $(stat -c '%u:%a' -- "$LEDGER_MYSQL_CNF") == 0:600 ]] || fail 'client file must be root-only'
[[ -d $LEDGER_GPG_HOME && ! -L $LEDGER_GPG_HOME && $(stat -c '%u:%a' -- "$LEDGER_GPG_HOME") == 0:700 ]] || fail 'keyring must be root-only'

mountpoint -q -- "$LEDGER_AVATAR_MOUNT" || fail 'avatar volume is not mounted'
avatar_dir=$(realpath -e -- "$LEDGER_AVATAR_DIR")
[[ $avatar_dir = "$LEDGER_AVATAR_MOUNT/"* && -f $avatar_dir/.avatar-volume.json ]] || fail 'avatar directory is outside the mounted volume'
marker_env=$(/usr/local/bin/node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).environment' "$avatar_dir/.avatar-volume.json") || fail 'invalid avatar volume marker'
[[ $marker_env == "$LEDGER_BACKUP_ENV" ]] || fail 'avatar volume environment mismatch'
backup_dir=$(realpath -e -- "$LEDGER_BACKUP_DIR")
[[ $(stat -c '%d' -- "$backup_dir") != "$(stat -c '%d' -- "$LEDGER_AVATAR_MOUNT")" ]] || fail 'backup destination is on the source filesystem'
[[ -S $LEDGER_MYSQL_SOCKET ]] || fail 'MySQL socket unavailable'
mysql=("$LEDGER_MYSQL_BIN/mysql" "--defaults-file=$LEDGER_MYSQL_CNF" --protocol=socket "--socket=$LEDGER_MYSQL_SOCKET" "--database=$LEDGER_MYSQL_SCHEMA" --batch --skip-column-names)
identity=$("${mysql[@]}" -e "SELECT @@global.server_uuid, DATABASE(), SUBSTRING_INDEX(@@version, '-', 1);")
[[ $identity == "$LEDGER_MYSQL_UUID"$'\t'"$LEDGER_MYSQL_SCHEMA"$'\t'8.4.11 ]] || fail 'source instance, schema or version mismatch'
[[ $(systemctl show --property=LoadState --value "$LEDGER_BACKUP_APP") == loaded ]] || fail 'application unit must be defined'
state=$(systemctl show --property=ActiveState --value "$LEDGER_BACKUP_APP")
if [[ $mode != maintenance ]]; then
    [[ $state == active ]] || fail 'application must be active before scheduled backup'
else
    [[ $state == inactive ]] || fail 'maintenance backup requires a stopped application'
fi

stage=
resume=no
cleanup() {
    local status=$?
    if [[ $resume == yes ]]; then
        if [[ $mode == worker ]]; then
            if ! resume_worker_source; then
                printf 'Backup: worker source restart failed; recovery marker retained.\n' >&2
                status=1
            fi
        elif ! systemctl start "$LEDGER_BACKUP_APP" || ! systemctl is-active --quiet "$LEDGER_BACKUP_APP"; then
            printf 'Backup: application restart failed after stopping writes.\n' >&2
            status=1
        fi
    fi
    if [[ -n $stage ]]; then
        rm -f -- "$stage/manifest" "$stage/database.sql.gpg" "$stage/avatars.tar.gpg" "$stage/SHA256SUMS" || status=1
        rmdir -- "$stage" || status=1
    fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
stage=$(mktemp -d -- "$backup_dir/.pending.XXXXXX")
if [[ $mode != maintenance ]]; then
    if [[ $mode == worker ]]; then
        # The maintenance lock protects the marker and its recovery action.
        marker_tmp=$(mktemp -- "$resume_marker.XXXXXX")
        printf '%s\n' "$LEDGER_BACKUP_APP" > "$marker_tmp"
        mv -T -- "$marker_tmp" "$resume_marker"
    fi
    resume=yes
    systemctl stop "$LEDGER_BACKUP_APP"
fi
[[ $(systemctl show --property=ActiveState --value "$LEDGER_BACKUP_APP") == inactive ]] || fail 'application did not stop'
[[ -z $(find "$avatar_dir" ! -type f ! -type d -print -quit) ]] || fail 'avatar tree contains a link or special file'
[[ $("${mysql[@]}" -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_TYPE='BASE TABLE' AND ENGINE <> 'InnoDB';") == 0 ]] || fail 'non-InnoDB base table'
revision=$(cat -- "$LEDGER_BACKUP_REVISION")
[[ $revision =~ ^[a-f0-9]{40}$ ]] || fail 'release SHA invalid'
point=$(date -u +%Y%m%dT%H%M%SZ)
set_name="$point-${revision:0:12}"
[[ ! -e $backup_dir/$set_name && ! -L $backup_dir/$set_name ]] || fail 'recovery point already exists'
budget=(timeout --kill-after=5s 240s)
if [[ $mode == worker ]]; then budget=(timeout --foreground --kill-after=5s 240s); fi
encrypt=(gpg --batch --no-tty --homedir "$LEDGER_GPG_HOME" --trust-model always --recipient "$LEDGER_GPG_RECIPIENT" --encrypt)
"${budget[@]}" "$LEDGER_MYSQL_BIN/mysqldump" "--defaults-file=$LEDGER_MYSQL_CNF" --protocol=socket "--socket=$LEDGER_MYSQL_SOCKET" \
    --single-transaction --skip-lock-tables --no-tablespaces --set-gtid-purged=OFF --hex-blob --routines --events --triggers \
    "$LEDGER_MYSQL_SCHEMA" | "${budget[@]}" "${encrypt[@]}" --output "$stage/database.sql.gpg"
"${budget[@]}" tar --one-file-system -C "$avatar_dir" -cf - . | "${budget[@]}" "${encrypt[@]}" --output "$stage/avatars.tar.gpg"
printf 'format=1\nenvironment=%s\nsource_uuid=%s\nschema=%s\nrevision=%s\nauth_keyring_ref=%s\nrecovery_point_utc=%s\n' \
    "$LEDGER_BACKUP_ENV" "$LEDGER_MYSQL_UUID" "$LEDGER_MYSQL_SCHEMA" "$revision" "$LEDGER_BACKUP_AUTH_KEY_REF" "$point" > "$stage/manifest"
(cd "$stage" && sha256sum -- manifest database.sql.gpg avatars.tar.gpg > SHA256SUMS)
digest=$(sha256sum -- "$stage/SHA256SUMS")
mv -T --no-clobber -- "$stage" "$backup_dir/$set_name"
[[ ! -e $stage ]] || fail 'recovery point could not be published'
stage=
printf 'backup=%s sha256=%s\n' "$set_name" "${digest%% *}"
