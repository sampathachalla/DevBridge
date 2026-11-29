#!/usr/bin/env bash
# Prepares employeehub-a1-20260816-1635 for infrastructure/phase3/postgres/compose.yaml
# (runbook step 3, before `docker compose up`). Creates only what is missing; never overwrites.
#
# - TLS: a local CA and a server certificate for db.infrabridge.internal and 10.99.0.1 (R-08).
#   Clients connect by the name: node-postgres sends no server name for a bare IP, so Node would
#   check the certificate against "localhost". Each client host maps the name in /etc/hosts
#   (containers: extra_hosts) to 10.99.0.1.
# - Secrets: admin, provisioner and ib_ops_controller passwords, generated on this host.
# Postgres refuses a private key it cannot read or that others can read. The Alpine image runs
# as uid/gid 70, so keys and secrets are owner root, group 70, mode 0640.
# Nothing secret is printed. Store the generated passwords in the InfraBridge Secrets Manager by
# reading the files on this host; never copy them into Git, logs or chat.
set -euo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo "run as root (sudo)" >&2; exit 1; }
command -v openssl >/dev/null || { echo "missing command: openssl" >&2; exit 1; }

PG_GID=70   # postgres group in postgres:*-alpine images
BASE=/etc/infrabridge/postgres
TLS="${BASE}/tls"
SECRETS="${BASE}/secrets"
install -d -m 0750 -o root -g "$PG_GID" "$BASE" "$TLS" "$SECRETS"
install -d -m 0700 /var/lib/infrabridge/backups

if [[ ! -f "${TLS}/ca.key" ]]; then
  openssl req -x509 -new -nodes -newkey rsa:3072 -days 3650 -subj "/CN=InfraBridge Postgres CA" \
    -keyout "${TLS}/ca.key" -out "${TLS}/ca.crt" 2>/dev/null
  chmod 0600 "${TLS}/ca.key"
  chmod 0644 "${TLS}/ca.crt"
  echo "created ${TLS}/ca.crt (give this to clients that verify the server)"
fi

if [[ ! -f "${TLS}/server.key" ]]; then
  openssl req -new -nodes -newkey rsa:3072 -subj "/CN=db.infrabridge.internal" \
    -keyout "${TLS}/server.key" -out "${TLS}/server.csr" 2>/dev/null
  openssl x509 -req -in "${TLS}/server.csr" -CA "${TLS}/ca.crt" -CAkey "${TLS}/ca.key" -CAcreateserial \
    -days 825 -out "${TLS}/server.crt" \
    -extfile <(printf 'subjectAltName=DNS:db.infrabridge.internal,IP:10.99.0.1\nextendedKeyUsage=serverAuth\n') 2>/dev/null
  rm -f "${TLS}/server.csr"
  echo "created ${TLS}/server.crt for db.infrabridge.internal and 10.99.0.1"
fi
chown root:"$PG_GID" "${TLS}/server.key" && chmod 0640 "${TLS}/server.key"
chmod 0644 "${TLS}/server.crt"

for name in admin_password provisioner_password ib_ops_controller_password; do
  file="${SECRETS}/${name}"
  if [[ ! -f "$file" ]]; then
    # 40 hex characters (160 bits): no quotes, dollar signs or URL-reserved characters.
    openssl rand -hex 20 | tr -d '\n' >"$file"
    echo "created ${file}"
  fi
  chown root:"$PG_GID" "$file" && chmod 0640 "$file"
done

echo "ready: cd infrastructure/phase3/postgres && sudo docker compose up -d"
