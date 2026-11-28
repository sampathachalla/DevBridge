#!/usr/bin/env bash
set -euo pipefail

SERVICE="${1:?Usage: update.sh <tunnel-controller|tunnel-gateway>}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.host-caddy.yml}"

echo "Building and updating ${SERVICE}..."
docker compose -f "${COMPOSE_FILE}" build "${SERVICE}"
docker compose -f "${COMPOSE_FILE}" up -d --no-deps "${SERVICE}"
./scripts/healthcheck.sh
