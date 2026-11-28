#!/usr/bin/env bash
set -euo pipefail

echo "Checking container status..."
docker compose ps

echo "Checking tunnel-controller liveness & readiness..."
docker exec infrabridge-tunnel-controller wget -qO- http://127.0.0.1:3001/api/v1/health/live
echo ""
docker exec infrabridge-tunnel-controller wget -qO- http://127.0.0.1:3001/api/v1/health/ready
echo ""
