#!/usr/bin/env bash
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.host-caddy.yml}"
echo "Deploying InfraBridge using ${COMPOSE_FILE}..."
docker compose -f "${COMPOSE_FILE}" build
docker compose -f "${COMPOSE_FILE}" up -d
./scripts/healthcheck.sh
