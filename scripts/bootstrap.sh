#!/usr/bin/env bash
set -euo pipefail

DEPLOY_DIR="${1:-/opt/infrabridge}"
sudo mkdir -p "${DEPLOY_DIR}"
sudo chown -R "$(id -u):$(id -g)" "${DEPLOY_DIR}"

if [[ ! -f "${DEPLOY_DIR}/.env" && -f ".env.example" ]]; then
  cp .env.example "${DEPLOY_DIR}/.env"
  chmod 600 "${DEPLOY_DIR}/.env"
  echo "Created ${DEPLOY_DIR}/.env from .env.example — populate secrets before deploying."
fi

echo "Bootstrap complete at ${DEPLOY_DIR}"
