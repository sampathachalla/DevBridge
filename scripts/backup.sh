#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "${BACKUP_DIR}"
OUT_FILE="${BACKUP_DIR}/infrabridge-${TIMESTAMP}.sqlite"

# Use SQLite online backup API inside the controller container (WAL-safe)
docker exec infrabridge-tunnel-controller node -e "
  const Database = require('better-sqlite3');
  const db = new Database('/data/infrabridge.sqlite', { readonly: true });
  db.backup('/data/backup-tmp.sqlite').then(() => { db.close(); });
"
docker cp infrabridge-tunnel-controller:/data/backup-tmp.sqlite "${OUT_FILE}"
docker exec infrabridge-tunnel-controller rm -f /data/backup-tmp.sqlite
echo "Consistent SQLite backup created at ${OUT_FILE}"
