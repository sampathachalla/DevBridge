#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "${BACKUP_DIR}"
OUT_FILE="${BACKUP_DIR}/instance-manager-${TIMESTAMP}.sqlite"

docker exec infrabridge-instance-manager node -e "
  const Database = require('better-sqlite3');
  const db = new Database('/data/instance-manager.sqlite', { readonly: true });
  db.backup('/data/backup-tmp.sqlite').then(() => { db.close(); });
"
docker cp infrabridge-instance-manager:/data/backup-tmp.sqlite "${OUT_FILE}"
docker exec infrabridge-instance-manager rm -f /data/backup-tmp.sqlite
echo "Consistent Instance Manager SQLite backup created at ${OUT_FILE}"
