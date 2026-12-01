#!/usr/bin/env bash
set -euo pipefail
umask 077

CONTAINER=${INFRABRIDGE_POSTGRES_CONTAINER:-infrabridge-postgres}
BACKUP_ROOT=${INFRABRIDGE_BACKUP_ROOT:-/var/lib/infrabridge/backups}
SYNTH_RE='^ib_synth_[a-z0-9_]+$'
RESTORE_RE='^ib_synth_restore_[0-9]{8}t[0-9]{6}z$'
UUID_RE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

admin_exec() {
  docker exec -i "$CONTAINER" sh -c 'PGPASSWORD="$(cat /run/secrets/postgres_admin_password)" exec "$@"' sh "$@"
}
psql_db() { local database=$1; shift; admin_exec psql -X -q -At -F '|' -v ON_ERROR_STOP=1 -U infrabridge_admin -d "$database" "$@"; }
synthetic() { [[ "$1" =~ $SYNTH_RE && ! "$1" =~ $RESTORE_RE ]]; }
restore_name() { [[ "$1" =~ $RESTORE_RE ]]; }
owner_of() {
  psql_db postgres -v db="$1" <<'SQL'
SELECT r.rolname FROM pg_database d JOIN pg_roles r ON r.oid=d.datdba WHERE d.datname=:'db';
SQL
}

prepare_isolation() {
  local a=$1 b=$2 owner_a owner_b
  synthetic "$a" && synthetic "$b" && [[ "$a" != "$b" ]] || { echo 'refusing non-synthetic or duplicate database' >&2; exit 2; }
  owner_a=$(owner_of "$a"); owner_b=$(owner_of "$b")
  synthetic "$owner_a" && synthetic "$owner_b" && [[ "$owner_a" != "$owner_b" ]] || { echo 'invalid synthetic ownership' >&2; exit 2; }
  for database in "$a" "$b"; do
    local database_owner
    database_owner=$(owner_of "$database")
    psql_db "$database" -v owner="$database_owner" <<'SQL'
CREATE TABLE IF NOT EXISTS infrabridge_acceptance_marker(value text PRIMARY KEY);
INSERT INTO infrabridge_acceptance_marker VALUES ('current-run') ON CONFLICT DO NOTHING;
SELECT format('ALTER TABLE infrabridge_acceptance_marker OWNER TO %I', :'owner') \gexec
SELECT format('SET ROLE %I', :'owner') \gexec
SELECT count(*) FROM infrabridge_acceptance_marker;
SQL
  done
  [[ $(psql_db postgres -v role="$owner_a" -v db="$a" <<<"SELECT has_database_privilege(:'role', :'db', 'CONNECT');") == t ]]
  [[ $(psql_db postgres -v role="$owner_a" -v db="$b" <<<"SELECT has_database_privilege(:'role', :'db', 'CONNECT');") == f ]]
  [[ $(psql_db postgres -v role="$owner_b" -v db="$a" <<<"SELECT has_database_privilege(:'role', :'db', 'CONNECT');") == f ]]
}

verify_backup() {
  local id=$1 expected=$2 row database path recorded real actual
  [[ "$id" =~ $UUID_RE && "$expected" =~ ^[0-9a-f]{64}$ ]] || { echo 'invalid backup arguments' >&2; exit 2; }
  row=$(psql_db ib_ops -v id="$id" <<'SQL'
SELECT database_name,path,checksum_sha256 FROM backup_jobs WHERE id=:'id' AND kind='backup' AND status='succeeded';
SQL
)
  IFS='|' read -r database path recorded <<<"$row"; synthetic "$database" || { echo 'backup is not synthetic' >&2; exit 2; }
  real=$(readlink -f -- "${path:-/nonexistent}")
  [[ -f "$real" && "$real" == "$BACKUP_ROOT/$database/"* ]] || { echo 'backup path escaped its database directory' >&2; exit 2; }
  actual=$(sha256sum "$real" | awk '{print $1}')
  [[ "$recorded" == "$expected" && "$actual" == "$expected" ]] || { echo 'backup checksum mismatch' >&2; exit 1; }
}

wait_restore() {
  local id=$1 source=$2 target=$3 timeout=$4 deadline status source_count target_count
  [[ "$id" =~ $UUID_RE ]] && synthetic "$source" && restore_name "$target" && [[ "$timeout" =~ ^[1-9][0-9]*$ ]] || { echo 'invalid restore arguments' >&2; exit 2; }
  deadline=$((SECONDS + timeout)); status=''
  while (( SECONDS < deadline )); do
    status=$(psql_db ib_ops -v id="$id" -v target="$target" <<<"SELECT status FROM backup_jobs WHERE id=:'id' AND kind='restore' AND restore_target=:'target';")
    [[ "$status" == succeeded ]] && break
    [[ "$status" == failed ]] && { echo 'restore failed' >&2; exit 1; }
    sleep 2
  done
  [[ "$status" == succeeded ]] || { echo 'restore timed out' >&2; exit 1; }
  source_count=$(psql_db "$source" <<<"SELECT count(*) FROM infrabridge_acceptance_marker;")
  target_count=$(psql_db "$target" <<<"SELECT count(*) FROM infrabridge_acceptance_marker;")
  [[ "$source_count" == "$target_count" ]] || { echo 'restored marker count differs' >&2; exit 1; }
}

rotate_password() {
  local database=$1 owner password
  synthetic "$database" || { echo 'refusing non-synthetic database' >&2; exit 2; }
  IFS= read -r password; [[ ${#password} -ge 24 ]] || { echo 'password is too short' >&2; exit 2; }
  owner=$(owner_of "$database"); synthetic "$owner" || { echo 'invalid synthetic owner' >&2; exit 2; }
  psql_db postgres -v role="$owner" -v password="$password" <<<"SELECT format('ALTER ROLE %I PASSWORD %L', :'role', :'password') \gexec"
}

cleanup_restore() {
  restore_name "$1" || { echo 'refusing non-restore database' >&2; exit 2; }
  admin_exec dropdb --if-exists -U infrabridge_admin "$1"
}

docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx true || { echo 'PostgreSQL container is not running' >&2; exit 1; }
case ${1:-} in
  prepare-and-assert-isolation) [[ $# == 3 ]] || exit 2; prepare_isolation "$2" "$3" ;;
  verify-backup) [[ $# == 3 ]] || exit 2; verify_backup "$2" "$3" ;;
  wait-and-verify-restore) [[ $# == 5 ]] || exit 2; wait_restore "$2" "$3" "$4" "$5" ;;
  rotate-synthetic-password) [[ $# == 2 ]] || exit 2; rotate_password "$2" ;;
  cleanup-restore) [[ $# == 2 ]] || exit 2; cleanup_restore "$2" ;;
  *) echo 'unsupported subcommand' >&2; exit 2 ;;
esac
