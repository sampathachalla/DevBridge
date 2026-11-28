#!/usr/bin/env bash
set -euo pipefail

BACKUP_FILE="${1:-}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.host-caddy.yml}"

echo "Rolling back InfraBridge..."
if [[ -n "${BACKUP_FILE}" ]]; then
  ./scripts/restore.sh "${BACKUP_FILE}"
fi
docker compose -f "${COMPOSE_FILE}" up -d
./scripts/healthcheck.sh
