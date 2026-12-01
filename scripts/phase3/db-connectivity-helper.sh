#!/usr/bin/env bash
set -euo pipefail
umask 077

IMAGE=${INFRABRIDGE_PSQL_IMAGE:-postgres:16.6-alpine3.20@sha256:1e59919c179e296eaf3cc701f4d50bab5c393d7ed9746c188c9d519489c998dc}
PREFIX_RE='^ib-accept-[a-z0-9]{8,32}$'
SYNTH_RE='^ib_synth_[a-z0-9_]+$'

[[ $# -ge 2 ]] || { echo 'usage: helper <command> <settings-file> [run-prefix]' >&2; exit 2; }
command_name=$1 settings=$2 prefix=${3:-}
if [[ "$command_name" == cleanup ]]; then
  [[ "$prefix" =~ $PREFIX_RE ]] || { echo 'unsafe run prefix' >&2; exit 2; }
  docker rm -f "${prefix}-psql" >/dev/null 2>&1 || true
  exit 0
fi
mode=$(stat -c '%a' "$settings" 2>/dev/null || stat -f '%Lp' "$settings")
[[ -f "$settings" && "$mode" == 600 ]] || { echo 'settings must be a mode-0600 file' >&2; exit 2; }

read_setting() { awk -F= -v key="$1" '$1==key {sub(/^[^=]*=/,""); print; found=1} END{if(!found) exit 1}' "$settings"; }
host=$(read_setting PGHOST); port=$(read_setting PGPORT); database=$(read_setting PGDATABASE)
user=$(read_setting PGUSER); password=$(read_setting PGPASSWORD); sslmode=$(read_setting PGSSLMODE); sslrootcert=$(read_setting PGSSLROOTCERT)
[[ "$host" == db.infrabridge.internal && "$port" == 5432 && "$database" =~ $SYNTH_RE && "$sslmode" == verify-full ]]
[[ "$user" =~ $SYNTH_RE && -n "$password" && "$sslrootcert" == /* && -r "$sslrootcert" ]] || { echo 'unsafe connection settings' >&2; exit 2; }
run_host() { PGPASSWORD="$password" PGCONNECT_TIMEOUT=10 psql -X -q -At -v ON_ERROR_STOP=1 "host=$host port=$port dbname=$database user=$user sslmode=verify-full sslrootcert=$sslrootcert" -c 'SELECT 1' | grep -qx 1; }
run_container() {
  [[ "$prefix" =~ $PREFIX_RE ]] || { echo 'unsafe run prefix' >&2; exit 2; }
  docker run --rm --name "${prefix}-psql" --add-host "$host:10.99.0.1" --env-file "$settings" -e PGSSLROOTCERT=/tmp/ca.crt -e PGCONNECT_TIMEOUT=10 -v "$sslrootcert:/tmp/ca.crt:ro" "$IMAGE" psql -X -q -At -v ON_ERROR_STOP=1 -c 'SELECT 1' | grep -qx 1
}
case "$command_name" in
  host) run_host ;;
  container) run_container ;;
  reject-no-tls) ! PGPASSWORD="$password" PGCONNECT_TIMEOUT=10 psql -X -q -At "host=$host port=$port dbname=$database user=$user sslmode=disable" -c 'SELECT 1' >/dev/null 2>&1 ;;
  reject-unauthorized) ! PGPASSWORD=invalid psql -X -q -At "host=$host port=$port dbname=$database user=postgres sslmode=verify-full sslrootcert=$sslrootcert connect_timeout=5" -c 'SELECT 1' >/dev/null 2>&1 ;;
  *) echo 'unsupported subcommand' >&2; exit 2 ;;
esac
