#!/usr/bin/env bash
# T038 / research.md R-15: backup and restore runner for infrabridge-postgres.
#
# Runs as root on the database host (employeehub-a1-20260816-1635), started every minute by
# infrastructure/phase3/postgres/backup-runner/infrabridge-db-backup.timer. One pass:
#   1. marks jobs that have been "running" for over 2 hours as failed (the runner died);
#   2. queues a nightly backup for each managed database that has none in the last 24 hours;
#   3. claims and runs up to 5 queued jobs from ib_ops.backup_jobs.
# Backups never leave this host. Restores only go into a new database named
# ib_synth_restore_<timestamp>, which nobody but the admin may connect to.
#
# Install (Codex, runbook step 3):
#   sudo install -m 0755 scripts/phase3/db-backup.sh /usr/local/sbin/infrabridge-db-backup
#   sudo install -m 0644 infrastructure/phase3/postgres/backup-runner/infrabridge-db-backup.{service,timer} /etc/systemd/system/
#   sudo systemctl daemon-reload && sudo systemctl enable --now infrabridge-db-backup.timer
set -euo pipefail
umask 077

CONTAINER=infrabridge-postgres
BACKUP_ROOT=/var/lib/infrabridge/backups
MAX_JOBS=5
DB_PATTERN='^ib_[a-z0-9_]{1,40}$'
RESTORE_PATTERN='^ib_synth_restore_[0-9]{8}t[0-9]{6}z$'
UUID_PATTERN='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

# Runs a program inside the container as the admin role. Arguments stay separate; no shell
# string is built from job data.
admin_exec() {
  docker exec -i "$CONTAINER" sh -c \
    'PGPASSWORD="$(cat /run/secrets/postgres_admin_password)" exec "$@"' sh "$@"
}
# psql against a database; SQL on stdin, values passed as -v variables and used as :'name'.
psql_db() {
  local db="$1"; shift
  admin_exec psql -X -q -At -F '|' -v ON_ERROR_STOP=1 -U infrabridge_admin -d "$db" "$@"
}
fail_job() {
  local message="${2:0:500}"
  psql_db ib_ops -v id="$1" -v message="$message" <<'SQL' || true
UPDATE backup_jobs SET status = 'failed', error = :'message', finished_at = now() WHERE id = :'id';
SQL
}

run_backup() {
  local id="$1" db="$2" dir ts out size sha
  dir="${BACKUP_ROOT}/${db}"
  install -d -m 0700 "$dir" "${dir}/weekly"
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  out="${dir}/${db}-${ts}.dump"
  if ! admin_exec pg_dump -Fc -U infrabridge_admin -d "$db" >"${out}.partial"; then
    rm -f "${out}.partial"
    fail_job "$id" "pg_dump failed"
    return
  fi
  mv "${out}.partial" "$out"
  sha="$(sha256sum "$out" | cut -d' ' -f1)"
  echo "${sha}  $(basename "$out")" >"${out}.sha256"
  size="$(stat -c %s "$out")"
  if [[ "$(date -u +%u)" == "7" ]]; then
    cp -p "$out" "${out}.sha256" "${dir}/weekly/"
  fi
  # Retention (R-09): 7 daily and 4 weekly per database.
  find "$dir" -maxdepth 1 -type f -name "${db}-*.dump" -printf '%T@ %p\n' |
    sort -rn | tail -n +8 | cut -d' ' -f2- |
    while read -r old; do rm -f "$old" "${old}.sha256"; done
  find "${dir}/weekly" -maxdepth 1 -type f -name "${db}-*.dump" -printf '%T@ %p\n' |
    sort -rn | tail -n +5 | cut -d' ' -f2- |
    while read -r old; do rm -f "$old" "${old}.sha256"; done
  psql_db ib_ops -v id="$id" -v path="$out" -v sha="$sha" -v size="$size" <<'SQL'
UPDATE backup_jobs
   SET status = 'succeeded', path = :'path', checksum_sha256 = :'sha', size_bytes = :'size', finished_at = now()
 WHERE id = :'id';
SQL
}

run_restore() {
  local id="$1" db="$2" source_id="$3" target="$4" row path expected real actual
  [[ "$source_id" =~ $UUID_PATTERN && "$target" =~ $RESTORE_PATTERN ]] || { fail_job "$id" "invalid restore request"; return; }
  row="$(psql_db ib_ops -v src="$source_id" -v db="$db" <<'SQL'
SELECT path, checksum_sha256 FROM backup_jobs
 WHERE id = :'src' AND database_name = :'db' AND kind = 'backup' AND status = 'succeeded';
SQL
)"
  IFS='|' read -r path expected <<<"$row"
  # The dump must be a regular file inside this database's backup folder.
  real="$(readlink -f -- "${path:-/nonexistent}" || true)"
  if [[ -z "$real" || ! -f "$real" || "$real" != "${BACKUP_ROOT}/${db}/"* ]]; then
    fail_job "$id" "source backup file is missing"
    return
  fi
  actual="$(sha256sum "$real" | cut -d' ' -f1)"
  if [[ "$actual" != "$expected" ]]; then
    fail_job "$id" "source backup checksum does not match"
    return
  fi
  if [[ -n "$(psql_db postgres -v t="$target" <<<"SELECT 1 FROM pg_database WHERE datname = :'t';")" ]]; then
    fail_job "$id" "restore target already exists"
    return
  fi
  admin_exec createdb -U infrabridge_admin "$target"
  # The copy holds another project's data: nobody but the admin may connect to it.
  psql_db postgres -v t="$target" <<<"SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'t') \\gexec"
  if ! admin_exec pg_restore --no-owner --no-acl -U infrabridge_admin -d "$target" <"$real"; then
    admin_exec dropdb -U infrabridge_admin "$target" || true
    fail_job "$id" "pg_restore failed"
    return
  fi
  psql_db ib_ops -v id="$id" -v sha="$actual" <<'SQL'
UPDATE backup_jobs SET status = 'succeeded', checksum_sha256 = :'sha', finished_at = now() WHERE id = :'id';
SQL
}

docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null | grep -qx true || { echo "${CONTAINER} is not running" >&2; exit 1; }
install -d -m 0700 "$BACKUP_ROOT"

# 1. A job left "running" by a runner that died.
psql_db ib_ops <<'SQL'
UPDATE backup_jobs SET status = 'failed', error = 'runner stopped before finishing', finished_at = now()
 WHERE status = 'running' AND started_at < now() - interval '2 hours';
SQL

# 2. Nightly backups for managed databases (not ib_ops, not restored copies).
psql_db postgres <<'SQL' | while read -r db; do
SELECT datname FROM pg_database
 WHERE datname ~ '^ib_[a-z0-9_]{1,40}$' AND datname <> 'ib_ops' AND datname !~ '^ib_synth_restore_';
SQL
  [[ "$db" =~ $DB_PATTERN ]] || continue
  psql_db ib_ops -v db="$db" <<'SQL'
INSERT INTO backup_jobs (database_name, kind, requested_by)
SELECT :'db', 'backup', 'scheduler'
 WHERE NOT EXISTS (SELECT 1 FROM backup_jobs
                    WHERE database_name = :'db' AND kind = 'backup' AND status <> 'failed'
                      AND created_at > now() - interval '24 hours');
SQL
done

# 3. Claim and run queued jobs, oldest first.
for _ in $(seq 1 "$MAX_JOBS"); do
  job="$(psql_db ib_ops <<'SQL'
UPDATE backup_jobs SET status = 'running', started_at = now()
 WHERE id = (SELECT id FROM backup_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
RETURNING id, kind, database_name, coalesce(source_backup_id::text, ''), coalesce(restore_target, '');
SQL
)"
  [[ -n "$job" ]] || break
  IFS='|' read -r id kind db source_id target <<<"$job"
  if [[ ! "$id" =~ $UUID_PATTERN || ! "$db" =~ $DB_PATTERN ]]; then
    echo "skipping malformed job" >&2
    continue
  fi
  case "$kind" in
    backup) run_backup "$id" "$db" ;;
    restore) run_restore "$id" "$db" "$source_id" "$target" ;;
    *) fail_job "$id" "unknown job kind" ;;
  esac
done
