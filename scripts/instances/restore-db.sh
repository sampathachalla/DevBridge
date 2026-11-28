#!/usr/bin/env bash
set -euo pipefail

BACKUP_FILE="${1:?Usage: restore-db.sh <backup.sqlite>}"
if [[ ! -f "${BACKUP_FILE}" ]]; then
  echo "Backup file not found: ${BACKUP_FILE}" >&2
  exit 1
fi

docker compose -f docker-compose.host-caddy.yml stop instance-manager
docker cp "${BACKUP_FILE}" infrabridge-instance-manager:/data/instance-manager.sqlite
docker exec -u root infrabridge-instance-manager rm -f /data/instance-manager.sqlite-wal /data/instance-manager.sqlite-shm
docker exec -u root infrabridge-instance-manager chown infrabridge:infrabridge /data/instance-manager.sqlite
docker compose -f docker-compose.host-caddy.yml start instance-manager
echo "Restored Instance Manager SQLite from ${BACKUP_FILE}"
