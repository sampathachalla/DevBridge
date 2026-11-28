#!/usr/bin/env bash
set -euo pipefail

BACKUP_FILE="${1:?Usage: restore.sh <backup.sqlite>}"
if [[ ! -f "${BACKUP_FILE}" ]]; then
  echo "Backup file not found: ${BACKUP_FILE}" >&2
  exit 1
fi

docker compose stop tunnel-controller
docker cp "${BACKUP_FILE}" infrabridge-tunnel-controller:/data/infrabridge.sqlite
docker exec -u root infrabridge-tunnel-controller rm -f /data/infrabridge.sqlite-wal /data/infrabridge.sqlite-shm
docker exec -u root infrabridge-tunnel-controller chown infrabridge:infrabridge /data/infrabridge.sqlite
docker compose start tunnel-controller
echo "Restored SQLite registry from ${BACKUP_FILE}"
