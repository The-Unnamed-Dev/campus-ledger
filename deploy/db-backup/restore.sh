#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'Restore: %s\n' "$1" >&2; exit 1; }

[[ $EUID == 0 && $# == 2 ]] || fail 'usage: sudo bash restore.sh ABSOLUTE_BACKUP_SET SHA256_OF_SHA256SUMS'
[[ $1 = /* && $2 =~ ^[a-f0-9]{64}$ ]] || fail 'invalid backup path or digest'
[[ ${LEDGER_RESTORE_APP:-} =~ ^campus-ledger-recovery(-[a-z0-9-]+)?\.service$ ]] || fail 'invalid recovery unit'
[[ ${LEDGER_RESTORE_OWNER:-} == "${LEDGER_RESTORE_APP%.service}" ]] || fail 'avatar owner must be the dedicated recovery identity'
[[ ${LEDGER_RESTORE_AUTH_KEY_REF:-} =~ ^[a-zA-Z0-9._:-]{1,128}$ ]] || fail 'invalid auth keyring reference'
[[ ${LEDGER_RESTORE_SOURCE_ENV:-} == test || ${LEDGER_RESTORE_SOURCE_ENV:-} == production ]] || fail 'invalid expected source environment'
[[ ${LEDGER_MYSQL_SCHEMA:-} =~ ^[a-zA-Z0-9_]{1,64}$ ]] || fail 'invalid schema'
[[ ${LEDGER_MYSQL_UUID:-} =~ ^[a-f0-9-]{36}$ ]] || fail 'invalid target UUID'
[[ -f $LEDGER_MYSQL_CNF && ! -L $LEDGER_MYSQL_CNF && $(stat -c '%u:%a' -- "$LEDGER_MYSQL_CNF") == 0:600 ]] || fail 'client file must be root-only'
[[ -d $LEDGER_GPG_HOME && ! -L $LEDGER_GPG_HOME && $(stat -c '%u:%a' -- "$LEDGER_GPG_HOME") == 0:700 ]] || fail 'keyring must be root-only'
[[ -d $1 && ! -L $1 && $(stat -c '%u:%a' -- "$1") == 0:700 ]] || fail 'backup set must be root-only'
backup=$(realpath -e -- "$1")
for file in manifest database.sql.gpg avatars.tar.gpg SHA256SUMS; do
    [[ -s $backup/$file && ! -L $backup/$file && $(stat -c '%u:%a' -- "$backup/$file") == 0:600 ]] || fail 'backup set is incomplete or has unsafe permissions'
done
digest=$(sha256sum -- "$backup/SHA256SUMS")
[[ ${digest%% *} == "$2" ]] || fail 'backup set does not match the recorded digest'
(cd "$backup" && sha256sum -- manifest database.sql.gpg avatars.tar.gpg) | cmp -s - "$backup/SHA256SUMS" || fail 'backup artifact checksum mismatch'
field() { sed -n "s/^$1=//p" "$backup/manifest"; }
[[ $(field format) == 1 && $(field schema) == "$LEDGER_MYSQL_SCHEMA" ]] || fail 'backup format or schema mismatch'
source_uuid=$(field source_uuid)
[[ $source_uuid =~ ^[a-f0-9-]{36}$ && $source_uuid != "$LEDGER_MYSQL_UUID" ]] || fail 'recovery must use a different MySQL instance'
[[ $(field environment) == "$LEDGER_RESTORE_SOURCE_ENV" ]] || fail 'source environment mismatch'
[[ $(field revision) =~ ^[a-f0-9]{40}$ ]] || fail 'source revision invalid'
[[ $(field auth_keyring_ref) == "$LEDGER_RESTORE_AUTH_KEY_REF" ]] || fail 'auth keyring reference does not match the recovery point'
lock_parent=$(dirname -- "$LEDGER_RESTORE_LOCK")
[[ $lock_parent = /run/lock/campus-ledger-* && -d $lock_parent && ! -L $lock_parent && $(stat -c '%u:%a' -- "$lock_parent") == 0:700 ]] || fail 'recovery lock directory must be root-only'
[[ ! -L $LEDGER_RESTORE_LOCK ]] || fail 'recovery lock must not be a link'
exec 9>>"$LEDGER_RESTORE_LOCK"
flock -n 9 || fail 'another recovery operation holds the lock'
[[ $(systemctl show --property=LoadState --value "$LEDGER_RESTORE_APP") == loaded ]] || fail 'recovery service must be defined'
[[ $(systemctl show --property=ActiveState --value "$LEDGER_RESTORE_APP") == inactive ]] || fail 'recovery service must be inactive'
jobs=$(systemctl list-jobs --no-legend --no-pager)
if awk -v unit="$LEDGER_RESTORE_APP" '$2==unit{found=1} END{exit !found}' <<< "$jobs"; then
    fail 'recovery service has a pending job'
fi
mountpoint -q -- "$LEDGER_AVATAR_MOUNT" || fail 'recovery volume is not mounted'
target_marker="$LEDGER_AVATAR_MOUNT/.campus-ledger-recovery"
[[ -f $target_marker && ! -L $target_marker && $(stat -c '%u:%a' -- "$target_marker") == 0:600 ]] || fail 'recovery volume approval marker must be root-only'
[[ $(cat -- "$target_marker") == "$LEDGER_MYSQL_UUID"$'\t'"$LEDGER_RESTORE_APP"$'\t'"$LEDGER_RESTORE_SOURCE_ENV" ]] || fail 'recovery volume approval marker mismatch'
parent=$(realpath -e -- "$(dirname -- "$LEDGER_AVATAR_DIR")")
avatar_dir="$parent/$(basename -- "$LEDGER_AVATAR_DIR")"
[[ $parent == "$LEDGER_AVATAR_MOUNT" || $parent == "$LEDGER_AVATAR_MOUNT/"* ]] || fail 'avatar target is outside the recovery mount'
[[ ! -e $avatar_dir && ! -L $avatar_dir ]] || fail 'avatar target must be absent'
id "$LEDGER_RESTORE_OWNER" >/dev/null || fail 'recovery avatar owner does not exist'
[[ -S $LEDGER_MYSQL_SOCKET ]] || fail 'MySQL socket unavailable'
mysql=("$LEDGER_MYSQL_BIN/mysql" "--defaults-file=$LEDGER_MYSQL_CNF" --protocol=socket "--socket=$LEDGER_MYSQL_SOCKET" "--database=$LEDGER_MYSQL_SCHEMA" --batch --skip-column-names)
identity=$("${mysql[@]}" -e "SELECT @@global.server_uuid, DATABASE(), SUBSTRING_INDEX(@@version, '-', 1);")
[[ $identity == "$LEDGER_MYSQL_UUID"$'\t'"$LEDGER_MYSQL_SCHEMA"$'\t'8.4.11 ]] || fail 'target instance, schema or version mismatch'
[[ $("${mysql[@]}" -e 'SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()) + (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE()) + (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA=DATABASE());') == 0 ]] || fail 'target schema must be empty'

decrypt=(gpg --batch --no-tty --homedir "$LEDGER_GPG_HOME" --decrypt)
"${decrypt[@]}" "$backup/database.sql.gpg" >/dev/null
stage=$(mktemp -d -- "$parent/.recovery.XXXXXX")
trap 'if [[ -d $stage ]]; then rm -rf --one-file-system -- "$stage"; fi' EXIT
"${decrypt[@]}" "$backup/avatars.tar.gpg" | tar --extract --no-same-owner --no-same-permissions --keep-old-files -C "$stage" -f -
[[ -f $stage/.avatar-volume.json && ! -L $stage/.avatar-volume.json ]] || fail 'recovered volume marker missing'
[[ -z $(find "$stage" ! -type f ! -type d -print -quit) ]] || fail 'avatar archive contains a link or special file'
marker_env=$(/usr/local/bin/node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).environment' "$stage/.avatar-volume.json") || fail 'invalid recovered avatar volume marker'
[[ $marker_env == "$LEDGER_RESTORE_SOURCE_ENV" ]] || fail 'recovered avatar volume environment mismatch'

if ! "${decrypt[@]}" "$backup/database.sql.gpg" | "${mysql[@]}"; then
    fail 'SQL restore failed; stop and inspect the partial recovery target before reuse'
fi
chown -R -- "$LEDGER_RESTORE_OWNER:$(id -gn "$LEDGER_RESTORE_OWNER")" "$stage"
mv -T --no-clobber -- "$stage" "$avatar_dir"
[[ ! -e $stage ]] || fail 'database restored but avatar publication failed; stop and inspect'
printf 'database and avatar volume restored for source revision %s; verify data before starting the service\n' "$(field revision)"
