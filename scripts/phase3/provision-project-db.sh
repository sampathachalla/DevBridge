#!/usr/bin/env bash
# Creates one database and its owner role per project and environment inside the existing
# infrabridge-postgres (research.md R-16). Run as root on the database host
# (employeehub-a1-20260816-1635). Safe to run again: existing databases are left alone.
#
#   sudo ./provision-project-db.sh ib_proscard_production ib_visitor_kiosk_production ...
#
# For each database `ib_<project>_<env>` it creates:
#   - role `ib_<project>_<env>_app` (LOGIN, member of ib_project_roles, which pg_hba.conf admits
#     from the application hosts), owning the database;
#   - CONNECT revoked from PUBLIC, so no other project role can open it.
# The role's password is generated here and kept at /etc/infrabridge/postgres/projects/<db>.password
# (root only). It is never printed. The project's own schema (init.sql or migrations) is applied by
# the project, as its own role (see each project's docker-compose `db-init` service).
set -euo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
[[ $# -gt 0 ]] || { echo "usage: $0 ib_<project>_<env> [...]" >&2; exit 2; }

CONTAINER=infrabridge-postgres
DIR=/etc/infrabridge/postgres/projects
install -d -m 0700 "$DIR"

as_provisioner() { # SQL on stdin
  docker exec -i "$CONTAINER" sh -c \
    'PGPASSWORD="$(cat /run/secrets/provisioner_password)" exec psql -X -q -At -v ON_ERROR_STOP=1 -U ib_provisioner -d postgres'
}

for db in "$@"; do
  [[ "$db" =~ ^ib_[a-z0-9_]{1,34}$ ]] || { echo "$db: name must match ^ib_[a-z0-9_]{1,34}$" >&2; exit 1; }
  role="${db}_app"
  pwfile="${DIR}/${db}.password"
  [[ -s "$pwfile" ]] || openssl rand -hex 24 | tr -d '\n' >"$pwfile"
  if [[ -n "$(printf "SELECT 1 FROM pg_database WHERE datname = '%s';\n" "$db" | as_provisioner)" ]]; then
    echo "$db: exists, left unchanged"
    continue
  fi
  # Values reach psql as variables and are quoted by format(%I, %L); nothing is spliced into SQL.
  {
    printf '\\set db %s\n\\set role %s\n\\set pw %s\n' "$db" "$role" "$(cat "$pwfile")"
    cat <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'role', :'pw') \gexec
SELECT format('GRANT ib_project_roles TO %I', :'role') \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'role') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db', :'role') \gexec
SQL
  } | as_provisioner
  echo "$db: created, owner $role (password in $pwfile)"
done
